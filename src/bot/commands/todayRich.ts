import { Composer } from "grammy";
import type { InputRichBlock, InputRichMessage } from "grammy/types";
import { DateTime } from "luxon";
import { getOrCreateUser } from "@/bot/session";
import { listUpcomingShifts } from "@/services/shiftsService";
import { listReminders } from "@/services/remindersService";
import { listNotes } from "@/services/notesService";
import { listSavedItems } from "@/services/savedService";
import { env } from "@/lib/env";

export const todayRichComposer = new Composer();

function available(ctx: any): boolean {
  return env.TODAY_RICH_ENABLED && (ctx.chat?.type ?? ctx.callbackQuery?.message?.chat?.type) === "private";
}

function buttons(items: Array<{ text: string; data: string }>): InputRichBlock {
  return {
    type: "buttons",
    align: "center",
    buttons: items.map((item) => ({ text: item.text, callback_data: item.data })),
  };
}

function formatTime(date: Date, timezone: string): string {
  return DateTime.fromJSDate(date, { zone: "utc" }).setZone(timezone).toFormat("HH:mm");
}

async function todayCard(ctx: any): Promise<InputRichMessage> {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const now = DateTime.now().setZone(user.timezone);
  const start = now.startOf("day").toJSDate();
  const end = now.endOf("day").toJSDate();
  const [allShifts, allReminders, notes, saved] = await Promise.all([
    listUpcomingShifts(user.id),
    listReminders(user.id),
    listNotes(user.id),
    listSavedItems(user.id),
  ]);
  const shifts = allShifts.filter((item) => item.startAt >= start && item.startAt <= end);
  const reminders = allReminders.filter((item) => item.dueAt >= start && item.dueAt <= end);

  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: `☀️ Сегодня — ${now.toFormat("dd.MM.yyyy")}` },
    { type: "paragraph", text: "📅 Смены" },
    { type: "paragraph", text: shifts.length
      ? shifts.map((item) => `• ${item.name ? item.name + " — " : ""}${formatTime(item.startAt, user.timezone)}`).join("\n")
      : "Сегодня смен нет." },
    { type: "paragraph", text: "🔔 Напоминания" },
    { type: "paragraph", text: reminders.length
      ? reminders.map((item) => `• ${formatTime(item.dueAt, user.timezone)} — ${item.voiceFileId ? "🎙️ Голосовое" : item.text}`).join("\n")
      : "Сегодня напоминаний нет." },
    { type: "paragraph", text: `📊 Состояние\n📝 Заметок: ${notes.length}\n🔖 Сохранёнок: ${saved.length}` },
    buttons([{ text: "📅 Календарь", data: "shift:calendar" }, { text: "📋 Смены", data: "shift:list" }]),
    buttons([{ text: "🔔 Напоминания", data: "menu:reminders" }, { text: "📝 Заметки", data: "menu:notes" }]),
    buttons([{ text: "🏠 Главное меню", data: "menu:main" }]),
  ];
  return { blocks };
}

async function showToday(ctx: any, edit: boolean): Promise<void> {
  const card = await todayCard(ctx);
  const message = ctx.callbackQuery?.message;
  if (edit && message) await ctx.api.editMessageText(message.chat.id, message.message_id, card);
  else await ctx.api.sendRichMessage(ctx.chat?.id ?? message?.chat.id, card);
}

todayRichComposer.command("today", async (ctx, next) => {
  if (!available(ctx)) return next();
  await showToday(ctx, false);
});

todayRichComposer.hears("☀️ Сегодня", async (ctx, next) => {
  if (!available(ctx)) return next();
  await showToday(ctx, false);
});

todayRichComposer.callbackQuery("menu:today", async (ctx, next) => {
  if (!available(ctx)) return next();
  await ctx.answerCallbackQuery();
  await showToday(ctx, true);
});
