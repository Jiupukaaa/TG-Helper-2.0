import { Composer, InlineKeyboard } from "grammy";
import type { InputRichBlock, InputRichMessage } from "grammy/types";
import { DateTime } from "luxon";
import { getOrCreateUser } from "@/bot/session";
import { listShiftsInRange } from "@/services/shiftsService";

export const shiftCalendarComposer = new Composer();
const DAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

function richButtons(items: Array<{ text: string; data: string }>): InputRichBlock {
  return {
    type: "buttons",
    buttons: items.map((item) => ({ text: item.text, callback_data: item.data })),
    align: "center",
  };
}

async function buildCalendar(userId: number, timezone: string, monthIso?: string): Promise<InputRichMessage> {
  const month = DateTime.fromISO(
    monthIso ?? DateTime.now().setZone(timezone).toFormat("yyyy-MM-01"),
    { zone: timezone },
  ).startOf("month");
  if (!month.isValid) throw new Error("Invalid calendar month");
  const shifts = await listShiftsInRange(
    userId,
    month.toUTC().toJSDate(),
    month.plus({ months: 1 }).toUTC().toJSDate(),
  );
  const byDay = new Map<number, number>();
  for (const shift of shifts) {
    const day = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(timezone).day;
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
  }

  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: "📅 Календарь смен" },
    { type: "paragraph", text: "🟢 — в этот день есть смена" },
    richButtons([
      { text: "‹", data: `shift:calendar:rich:month:${month.minus({ months: 1 }).toFormat("yyyy-MM-01")}` },
      { text: month.toFormat("LLLL yyyy"), data: "shift:calendar:rich:noop" },
      { text: "›", data: `shift:calendar:rich:month:${month.plus({ months: 1 }).toFormat("yyyy-MM-01")}` },
    ]),
    { type: "paragraph", text: DAYS.join("　") },
  ];

  let week: Array<{ text: string; data: string }> = [];
  for (let i = 1; i < month.startOf("month").weekday; i++) {
    week.push({ text: "·", data: "shift:calendar:rich:noop" });
  }
  for (let day = 1; day <= (month.daysInMonth ?? 0); day++) {
    const count = byDay.get(day) ?? 0;
    week.push({
      text: count ? `🟢${day}` : String(day),
      data: "shift:calendar:rich:noop",
    });
    if (month.set({ day }).weekday === 7) {
      blocks.push(richButtons(week));
      week = [];
    }
  }
  if (week.length) {
    while (week.length < 7) week.push({ text: "·", data: "shift:calendar:rich:noop" });
    blocks.push(richButtons(week));
  }

  const upcoming = shifts.slice(0, 8).map((shift) => {
    const local = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(timezone);
    return `• ${local.toFormat("dd.MM HH:mm")}${shift.name ? ` — ${shift.name}` : ""}`;
  }).join("\n");
  blocks.push({
    type: "paragraph",
    text: upcoming ? `Ближайшие в этом месяце:\n${upcoming}` : "В этом месяце смен нет.",
  });
  blocks.push(richButtons([
    { text: "📋 Мои смены", data: "shift:list" },
    { text: "🏠 Главная", data: "menu:main" },
  ]));
  return { blocks };
}

async function sendRichCalendar(ctx: any, userId: number, monthIso?: string): Promise<void> {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const card = await buildCalendar(userId, user.timezone, monthIso);
  await ctx.api.sendRichMessage(ctx.chat.id, card);
}

async function editRichCalendar(ctx: any, userId: number, monthIso: string): Promise<void> {
  const message = ctx.callbackQuery?.message;
  if (!message) return;
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const card = await buildCalendar(userId, user.timezone, monthIso);
  await ctx.api.editMessageText(message.chat.id, message.message_id, card);
}

shiftCalendarComposer.command("calendar", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  try {
    await sendRichCalendar(ctx, user.id);
  } catch (error) {
    console.error("Could not send Rich shift calendar:", error instanceof Error ? error.message : String(error));
    await ctx.reply("Не удалось открыть Rich-календарь. Попробуйте ещё раз.");
  }
});

shiftCalendarComposer.hears("🗓 Календарь", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  try {
    await sendRichCalendar(ctx, user.id);
  } catch (error) {
    console.error("Could not send Rich shift calendar:", error instanceof Error ? error.message : String(error));
    await ctx.reply("Не удалось открыть Rich-календарь. Попробуйте ещё раз.");
  }
});

shiftCalendarComposer.callbackQuery("shift:calendar:rich:noop", async (ctx) => {
  await ctx.answerCallbackQuery();
});

shiftCalendarComposer.callbackQuery(/^shift:calendar:rich:month:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  try {
    await editRichCalendar(ctx, user.id, ctx.match[1]!);
  } catch (error) {
    console.error("Could not edit Rich shift calendar:", error instanceof Error ? error.message : String(error));
    await ctx.reply("Не удалось обновить календарь. Откройте /calendar ещё раз.");
  }
});

// Legacy inline-calendar callbacks remain available for older messages.
async function renderLegacyCalendar(ctx: any, userId: number, monthIso?: string, edit = true) {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const month = DateTime.fromISO(
    monthIso ?? DateTime.now().setZone(user.timezone).toFormat("yyyy-MM-01"),
    { zone: user.timezone },
  ).startOf("month");
  const shifts = await listShiftsInRange(
    userId,
    month.toUTC().toJSDate(),
    month.plus({ months: 1 }).toUTC().toJSDate(),
  );
  const byDay = new Map<number, number>();
  for (const shift of shifts) {
    const day = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(user.timezone).day;
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
  }
  const keyboard = new InlineKeyboard();
  keyboard.text("‹", `shift:calendar:month:${month.minus({ months: 1 }).toFormat("yyyy-MM-01")}`)
    .text(month.toFormat("LLLL yyyy"), "shift:calendar:noop")
    .text("›", `shift:calendar:month:${month.plus({ months: 1 }).toFormat("yyyy-MM-01")}`).row();
  DAYS.forEach((day) => keyboard.text(day, "shift:calendar:noop"));
  keyboard.row();
  for (let i = 1; i < month.startOf("month").weekday; i++) keyboard.text(" ", "shift:calendar:noop");
  for (let day = 1; day <= (month.daysInMonth ?? 0); day++) {
    const count = byDay.get(day) ?? 0;
    keyboard.text(count ? `🟢${day}` : String(day), "shift:calendar:noop");
    if (month.set({ day }).weekday === 7) keyboard.row();
  }
  if (month.endOf("month").weekday !== 7) keyboard.row();
  const upcoming = shifts.slice(0, 8).map((shift) => {
    const local = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(user.timezone);
    return `• ${local.toFormat("dd.MM HH:mm")}${shift.name ? ` — ${shift.name}` : ""}`;
  }).join("\n");
  const text = `📅 Календарь смен\n\n🟢 — есть смена\n\n${upcoming ? `Ближайшие в этом месяце:\n${upcoming}` : "В этом месяце смен нет."}`;
  keyboard.row().text("📋 Мои смены", "shift:list").text("🏠 Главная", "menu:main");
  if (edit) await ctx.editMessageText(text, { reply_markup: keyboard });
  else await ctx.reply(text, { reply_markup: keyboard });
}

shiftCalendarComposer.callbackQuery("shift:calendar", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  await renderLegacyCalendar(ctx, user.id);
});
shiftCalendarComposer.callbackQuery("shift:calendar:noop", async (ctx) => {
  await ctx.answerCallbackQuery();
});
shiftCalendarComposer.callbackQuery(/^shift:calendar:month:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  await renderLegacyCalendar(ctx, user.id, ctx.match[1]);
});
