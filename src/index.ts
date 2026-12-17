import { Bot, webhookCallback } from "grammy";
import { registerHandlers } from "@/bot/commands";
import { env as runtimeSecrets, setRuntimeEnv, type RuntimeEnv } from "@/lib/env";
import { setDB } from "@/db/client";
import { claimDueReminders, markReminderFailed, markReminderSent } from "@/services/remindersService";
import { cleanupPastShifts } from "@/services/shiftsService";
import { claimWebhookUpdate } from "@/services/webhookDedupService";
import { formatLocalDateTime } from "@/lib/time";
import { getShiftExport } from "@/services/shiftExportService";

type Env = RuntimeEnv;

let botInstance: Bot | undefined;
let commandSetupAttempted = false;

function getBot(): Bot {
  if (botInstance) return botInstance;
  const bot = new Bot(runtimeSecrets.TELEGRAM_BOT_TOKEN);
  bot.catch((err) => {
    console.error("Telegram update processing failed:", err.message);
  });
  registerHandlers(bot);
  botInstance = bot;
  return bot;
}

async function ensureBotCommands(bot: Bot): Promise<void> {
  if (commandSetupAttempted) return;
  commandSetupAttempted = true;
  try {
    await bot.api.setMyCommands([]);
    await bot.api.setChatMenuButton({ menu_button: { type: "default" } });
  } catch (error) {
    console.error("Telegram bot menu configuration failed:", error instanceof Error ? error.message : String(error));
  }
}


async function validateTelegramInitData(raw: string, botToken: string): Promise<number | null> {
  const params = new URLSearchParams(raw);
  const receivedHash = params.get("hash");
  const userRaw = params.get("user");
  const authDateRaw = params.get("auth_date");
  if (!receivedHash || !userRaw || !authDateRaw) return null;
  const authDate = Number(authDateRaw);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(authDate) || authDate > nowSeconds + 60 || nowSeconds - authDate > 3600) return null;

  const encoder = new TextEncoder();
  const dataCheckString = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .map(([key, value]) => `${key}=${value}`)
    .sort((a, b) => a.localeCompare(b))
    .join("\n");

  const webAppDataKey = await crypto.subtle.importKey(
    "raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const secret = await crypto.subtle.sign("HMAC", webAppDataKey, encoder.encode(botToken));
  const signingKey = await crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", signingKey, encoder.encode(dataCheckString)));
  const expectedHash = [...signature].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (expectedHash.length !== receivedHash.length) return null;
  let difference = 0;
  for (let i = 0; i < expectedHash.length; i++) difference |= expectedHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
  if (difference !== 0) return null;

  try {
    const user = JSON.parse(userRaw) as { id?: unknown };
    return typeof user.id === "number" && Number.isSafeInteger(user.id) ? user.id : null;
  } catch {
    return null;
  }
}

async function serveShiftExport(request: Request, env: Env, token: string): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/i.test(token)) return Response.json({ error: "Экспорт не найден." }, { status: 404 });
  const initData = request.headers.get("x-telegram-init-data");
  if (!initData) return Response.json({ error: "Откройте приложение через Telegram." }, { status: 401 });
  const telegramId = await validateTelegramInitData(initData, runtimeSecrets.TELEGRAM_BOT_TOKEN);
  if (telegramId === null) return Response.json({ error: "Не удалось подтвердить Telegram-авторизацию. Закройте и снова откройте приложение." }, { status: 401 });

  const user = await env.DB.prepare("SELECT id FROM users WHERE telegramId = ?").bind(telegramId).first<{ id: number }>();
  if (!user) return Response.json({ error: "Пользователь не найден." }, { status: 403 });
  const exported = await getShiftExport(token);
  if (!exported || exported.ownerId !== user.id) return Response.json({ error: "Экспорт истёк или недоступен." }, { status: 404 });
  return Response.json(exported.payload, { headers: { "cache-control": "no-store" } });
}

function isPermanentTelegramError(error: unknown): boolean {
  const value = error as { description?: string; error_code?: number };
  if (value?.error_code === 403) return true;
  const description = value?.description ?? "";
  return /chat not found|user is deactivated/i.test(description);
}

async function dispatchReminders(): Promise<{ cleanedShifts: number; claimed: number; sent: number; failed: number }> {
  const bot = getBot();
  const cleanedShifts = await cleanupPastShifts();
  const claimed = await claimDueReminders();
  let sent = 0;
  let failed = 0;

  for (const reminder of claimed) {
    try {
      const chatId = reminder.owner.telegramId;
      if (reminder.voiceFileId) {
        await bot.api.sendVoice(chatId, reminder.voiceFileId, {
          caption: `⏰ Напоминание (${formatLocalDateTime(reminder.dueAt, reminder.owner.timezone)})`,
        });
      } else {
        const localTime = formatLocalDateTime(reminder.dueAt, reminder.owner.timezone);
        await bot.api.sendMessage(chatId, `⏰ Напоминание (${localTime}):\n${reminder.text}`);
      }
      await markReminderSent(reminder.id);
      sent += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      await markReminderFailed(reminder.id, message, isPermanentTelegramError(error));
      failed += 1;
      console.error("Reminder delivery failed for reminder", reminder.id, message);
    }
  }

  return { cleanedShifts, claimed: claimed.length, sent, failed };
}

async function initializeRequest(env: Env): Promise<void> {
  setRuntimeEnv(env);
  setDB(env.DB);
  await env.DB.exec("PRAGMA foreign_keys = ON");
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      await initializeRequest(env);
    } catch (error) {
      console.error("D1 initialization failed:", error instanceof Error ? error.message : String(error));
      return new Response("Database unavailable", { status: 500 });
    }

    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    if (request.method === "POST" && url.pathname === "/telegram") {
      if (request.headers.get("x-telegram-bot-api-secret-token") !== runtimeSecrets.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }

      const updatePayload = await request.clone().json().catch(() => null) as { update_id?: unknown } | null;
      if (updatePayload && typeof updatePayload.update_id === "number" && Number.isSafeInteger(updatePayload.update_id)) {
        try {
          const claimed = await claimWebhookUpdate(updatePayload.update_id);
          if (!claimed) return new Response("ok", { status: 200 });
        } catch (error) {
          // Deduplication is best-effort: never acknowledge and silently discard a
          // callback/message update just because the deduplication table is out of sync.
          console.error(
            "Telegram webhook deduplication failed; processing update without deduplication:",
            error instanceof Error ? error.message : String(error),
          );
        }
      }

      const bot = getBot();
      await ensureBotCommands(bot);
      try {
        const response = await webhookCallback(bot, "cloudflare-mod")(request);
        if (response.status >= 500) {
          console.error("Telegram webhook returned an internal error.");
          return new Response("ok", { status: 200 });
        }
        return response;
      } catch (error) {
        console.error("Telegram update processing failed:", error instanceof Error ? error.message : String(error));
        return new Response("ok", { status: 200 });
      }
    }

    const exportMatch = /^\/api\/shift-exports\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (request.method === "GET" && exportMatch) {
      return serveShiftExport(request, env, exportMatch[1]!);
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil((async () => {
      try {
        await initializeRequest(env);
        await dispatchReminders();
      } catch (error) {
        console.error("Scheduled reminder dispatch failed:", error instanceof Error ? error.message : String(error));
      }
    })());
  },
};
