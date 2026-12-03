import { Composer } from "grammy";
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

function formatUpcomingShifts(
  shifts: Awaited<ReturnType<typeof listShiftsInRange>>,
  timezone: string,
): string {
  return shifts.map((shift) => {
    const local = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(timezone);
    return `• ${local.toFormat("dd.MM HH:mm")}${shift.name ? ` — ${shift.name}` : ""}`;
  }).join("\n");
}

async function buildCalendar(userId: number, timezone: string, monthIso?: string): Promise<InputRichMessage> {
  const month = DateTime.fromISO(
    monthIso ?? DateTime.now().setZone(timezone).toFormat("yyyy-MM-01"),
    { zone: timezone },
  ).startOf("month");
  if (!month.isValid) throw new Error("Invalid calendar month");
  const monthEnd = month.plus({ months: 1 });
  const shifts = (await listShiftsInRange(
    userId,
    month.toUTC().toJSDate(),
    monthEnd.toUTC().toJSDate(),
  )).filter((shift) => {
    const localStart = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(timezone);
    return localStart >= month && localStart < monthEnd;
  });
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
  ];

  // A seven-column Rich Message table keeps weekday labels and dates aligned.
  const calendarRows: NonNullable<Extract<InputRichBlock, { type: "table" }>["cells"]> = [
    DAYS.map((day) => ({
      text: day,
      align: "center",
      valign: "middle",
      is_header: true,
    })),
  ];
  let week: typeof calendarRows[number] = [];
  for (let i = 1; i < month.startOf("month").weekday; i++) {
    week.push({ align: "center", valign: "middle" });
  }
  for (let day = 1; day <= (month.daysInMonth ?? 0); day++) {
    const count = byDay.get(day) ?? 0;
    week.push({
      text: count ? `🟢 ${day}` : String(day),
      align: "center",
      valign: "middle",
    });
    if (month.set({ day }).weekday === 7) {
      calendarRows.push(week);
      week = [];
    }
  }
  if (week.length) {
    while (week.length < 7) week.push({ align: "center", valign: "middle" });
    calendarRows.push(week);
  }
  blocks.push({ type: "table", cells: calendarRows });

  const upcoming = formatUpcomingShifts(shifts, timezone);
  blocks.push({
    type: "paragraph",
    text: upcoming ? `Ближайшие в этом месяце:\n${upcoming}` : "В этом месяце смен нет.",
  });
  if (upcoming) {
    // Telegram's native copy_text button is limited to 256 characters.
    // For longer lists, send only the list as a separate plain-text message.
    if (Array.from(upcoming).length <= 256) {
      blocks.push({
        type: "buttons",
        buttons: [{
          text: "📋 Скопировать ближайшие смены",
          copy_text: { text: upcoming },
        }],
        align: "center",
      });
    } else {
      blocks.push(richButtons([{
        text: "📋 Получить текст ближайших смен",
        data: `shift:calendar:rich:copy:${month.toFormat("yyyy-MM-01")}`,
      }]));
    }
  }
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

async function showCalendarError(ctx: any, message: string): Promise<void> {
  const current = ctx.callbackQuery?.message;
  if (!current) return;
  try {
    await ctx.api.editMessageText(current.chat.id, current.message_id, {
      blocks: [
        { type: "heading", size: 2, text: "⚠️ Не удалось открыть календарь" },
        { type: "paragraph", text: message },
        richButtons([{ text: "🏠 Главное меню", data: "menu:main" }]),
      ],
    });
  } catch (error) {
    console.error("Could not display Rich calendar error in-place:", error instanceof Error ? error.message : String(error));
  }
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
    await showCalendarError(ctx, "Не удалось обновить календарь. Попробуйте открыть раздел ещё раз.");
  }
});

shiftCalendarComposer.callbackQuery(/^shift:calendar:rich:copy:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const month = DateTime.fromISO(ctx.match[1]!, { zone: user.timezone }).startOf("month");
  if (!month.isValid) {
    await ctx.reply("Не удалось подготовить список смен. Откройте календарь ещё раз.");
    return;
  }
  const monthEnd = month.plus({ months: 1 });
  const shifts = (await listShiftsInRange(
    user.id,
    month.toUTC().toJSDate(),
    monthEnd.toUTC().toJSDate(),
  )).filter((shift) => {
    const localStart = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(user.timezone);
    return localStart >= month && localStart < monthEnd;
  });
  const upcoming = formatUpcomingShifts(shifts, user.timezone);
  if (upcoming) await ctx.reply(upcoming);
  else await ctx.reply("В этом месяце смен нет.");
});

shiftCalendarComposer.callbackQuery("shift:calendar", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  try {
    await editRichCalendar(ctx, user.id, DateTime.now().setZone(user.timezone).toFormat("yyyy-MM-01"));
  } catch (error) {
    console.error("Could not open Rich shift calendar:", error instanceof Error ? error.message : String(error));
    await showCalendarError(ctx, "Попробуйте открыть раздел ещё раз.");
  }
});
