import { Composer } from "grammy";
import type { InputRichBlock, InputRichMessage } from "grammy/types";
import { DateTime } from "luxon";
import { SessionStep } from "@/db/types";
import { clearSession, getOrCreateUser, getSession, setSessionStep } from "@/bot/session";
import { DEFAULT_TIMEZONE } from "@/lib/time";
import { trackPendingInputMessage, deletePendingInputMessages } from "@/bot/inputMessages";
import {
  createShifts, deleteAllShiftGroups, deleteShift, deleteShiftGroup,
  getOwnedShift, listUpcomingShifts, listUpcomingShiftsInGroup, updateShift,
} from "@/services/shiftsService";

export const shiftsRichComposer = new Composer();
const DAY_NAMES = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
type Draft = {
  flow?: "manual" | "cycle" | "edit";
  dates?: string[];
  calendarMonth?: string;
  time?: string;
  endTime?: string;
  workDays?: number;
  offDays?: number;
  firstDate?: string;
  editShiftId?: number;
  pendingStarts?: string[];
  pendingEnds?: string[];
  richChatId?: number;
  richMessageId?: number;
  accepted?: string[];
};
const draftOf = (session: any): Draft => (session?.draft as Draft | null) ?? {};
type Button = { text: string; data: string; style?: "success" | "danger" };
function buttons(items: Button[]): InputRichBlock {
  return { type: "buttons", align: "center", buttons: items.map((item) => ({
    text: item.text, callback_data: item.data, ...(item.style ? { style: item.style } : {}),
  })) };
}
function card(title: string, paragraphs: string[] = [], rows: Button[][] = []): InputRichMessage {
  const blocks: InputRichBlock[] = [{ type: "heading", size: 2, text: title }];
  for (const paragraph of paragraphs) blocks.push({ type: "paragraph", text: paragraph });
  for (const row of rows) blocks.push(buttons(row));
  return { blocks };
}
function menuCard(): InputRichMessage {
  return card("📅 График работы", ["Управление сменами"], [
    [{ text: "➕ Добавить смены", data: "shift:rich:manual:start" }],
    [{ text: "🔄 Повторяющийся график", data: "shift:rich:cycle:start" }],
    [{ text: "📋 Мои смены", data: "shift:rich:list:0" }],
    [{ text: "🕒 Свободное время", data: "shift:free:rich:start" }],
    [{ text: "⬅️ Главное меню", data: "menu:main" }],
  ]);
}
function cancelRow(): Button[] { return [{ text: "❌ Отмена", data: "shift:rich:cancel", style: "danger" }]; }
function parseTime(value: string) {
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]), minute = Number(match[2]);
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}
function parseDate(value: string, timezone: string) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const date = DateTime.fromObject({ day: Number(match[1]), month: Number(match[2]), year: Number(match[3]) }, { zone: timezone });
  return date.isValid ? date.startOf("day") : null;
}
function shiftStart(date: DateTime, time: { hour: number; minute: number }) {
  return date.set({ hour: time.hour, minute: time.minute, second: 0, millisecond: 0 }).toJSDate();
}
function shiftEnd(date: DateTime, time: { hour: number; minute: number }, startAt: Date) {
  let end = date.set({ hour: time.hour, minute: time.minute, second: 0, millisecond: 0 });
  if (end.toMillis() <= startAt.getTime()) end = end.plus({ days: 1 });
  return end.toJSDate();
}
function parseName(text: string): string | null | undefined {
  const value = text.trim();
  if (value === "-") return null;
  if (!value || value.length > 100) return undefined;
  return value;
}
function calendarCard(month: DateTime, selected: string[]): InputRichMessage {
  const today = DateTime.now().setZone(month.zoneName ?? "UTC");
  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: "➕ Добавление смен" },
    { type: "paragraph", text: "Выберите одну или несколько дат. ✅ — выбранная дата, ★ — сегодняшний день." },
    buttons([
      { text: "‹", data: "shift:rich:manual:month:" + month.minus({ months: 1 }).toFormat("yyyy-MM-01") },
      { text: month.toFormat("LLLL yyyy"), data: "shift:rich:noop" },
      { text: "›", data: "shift:rich:manual:month:" + month.plus({ months: 1 }).toFormat("yyyy-MM-01") },
    ]),
  ];

  // Keep weekday labels and dates in identical seven-button rows.
  // Rich Message table cells are not interactive, so dates must be buttons.
  blocks.push(buttons(DAY_NAMES.map((day) => ({ text: day, data: "shift:rich:noop" }))));
  let week: Button[] = [];
  for (let i = 1; i < month.startOf("month").weekday; i++) {
    week.push({ text: "·", data: "shift:rich:noop" });
  }
  for (let day = 1; day <= (month.daysInMonth ?? 0); day++) {
    const date = month.set({ day }), iso = date.toFormat("yyyy-MM-dd");
    const isToday = date.hasSame(today, "day");
    const marker = (isToday ? "★ " : "") + (selected.includes(iso) ? "✅ " : "");
    week.push({
      text: marker + day,
      data: "shift:rich:manual:date:" + iso,
    });
    if (date.weekday === 7) {
      blocks.push(buttons(week));
      week = [];
    }
  }
  if (week.length) {
    while (week.length < 7) week.push({ text: "·", data: "shift:rich:noop" });
    blocks.push(buttons(week));
  }
  blocks.push({ type: "paragraph", text: "Выбрано дат: " + selected.length });
  blocks.push(buttons([{ text: "Продолжить", data: "shift:rich:manual:done", style: "success" }]));
  blocks.push(buttons(cancelRow()));
  return { blocks };
}
function listCard(shifts: Awaited<ReturnType<typeof listUpcomingShifts>>, timezone: string, page: number): InputRichMessage {
  const pageSize = 8, totalPages = Math.max(1, Math.ceil(shifts.length / pageSize));
  const current = shifts.slice(page * pageSize, (page + 1) * pageSize);
  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: "📋 Мои будущие смены" },
    { type: "paragraph", text: shifts.length ? "Всего будущих смен: " + shifts.length : "Будущих смен пока нет." },
  ];
  for (const shift of current) {
    const start = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(timezone).toFormat("dd.MM.yyyy HH:mm");
    const end = shift.endAt ? DateTime.fromJSDate(shift.endAt, { zone: "utc" }).setZone(timezone).toFormat("HH:mm") : "не задано";
    blocks.push({ type: "paragraph", text: (shift.name ? "📌 " + shift.name + "\n" : "") + start + "–" + end + (shift.cycleGroupId ? "\n🔄 Циклический график" : "") });
    blocks.push(buttons([
      { text: "Открыть", data: "shift:rich:detail:" + shift.id },
      { text: "🗑", data: "shift:rich:delete:" + shift.id, style: "danger" },
      ...(shift.cycleGroupId ? [{ text: "Весь график", data: "shift:rich:group:" + shift.cycleGroupId, style: "danger" as const }] : []),
    ]));
  }
  if (totalPages > 1) {
    const nav: Button[] = [];
    if (page > 0) nav.push({ text: "‹", data: "shift:rich:list:" + (page - 1) });
    nav.push({ text: (page + 1) + "/" + totalPages, data: "shift:rich:noop" });
    if (page < totalPages - 1) nav.push({ text: "›", data: "shift:rich:list:" + (page + 1) });
    blocks.push(buttons(nav));
  }
  blocks.push(buttons([{ text: "🗑 Удалить все повторяющиеся", data: "shift:rich:groups:delete", style: "danger" }]));
  blocks.push(buttons([{ text: "➕ Добавить смены", data: "shift:rich:manual:start" }, { text: "⬅️ К графику", data: "menu:shifts" }]));
  return { blocks };
}
async function editCard(ctx: any, draft: Draft, message: InputRichMessage) {
  if (!draft.richChatId || !draft.richMessageId) return;
  await ctx.api.editMessageText(draft.richChatId, draft.richMessageId, message);
}
async function showMenu(ctx: any, chatId: number, edit = false) {
  const message = ctx.callbackQuery?.message;
  if (edit && message) {
    await ctx.api.editMessageText(message.chat.id, message.message_id, menuCard());
    return;
  }
  await ctx.api.sendRichMessage(chatId, menuCard());
}
async function startFlow(ctx: any, userId: number, draft: Draft, step: string, message: InputRichMessage) {
  const currentMessage = ctx.callbackQuery.message;
  const chatId = currentMessage.chat.id;
  const messageId = currentMessage.message_id;
  await ctx.api.editMessageText(chatId, messageId, message);
  await setSessionStep(userId, step as any, { ...draft, richChatId: chatId, richMessageId: messageId });
}
async function active(ctx: any, userId: number) {
  const session = await getSession(userId), draft = draftOf(session), message = ctx.callbackQuery?.message;
  if (!session || !message || draft.richChatId !== message.chat.id || draft.richMessageId !== message.message_id) return null;
  return { session, draft };
}
async function updateDraft(ctx: any, userId: number, step: string, draft: Draft, prompt: string) {
  await setSessionStep(userId, step as any, draft);
  await editCard(ctx, draft, card("📅 График работы", [prompt], [cancelRow()]));
}
function listPageFromCallback(data: string) { const n = Number(data); return Number.isInteger(n) && n >= 0 ? n : 0; }

shiftsRichComposer.command("shifts", async (ctx, next) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const session = await getSession(user.id);
  if (session && session.step !== SessionStep.IDLE) {
    await ctx.reply("Сначала завершите или отмените текущий сценарий. Затем откройте график снова.");
    return;
  }
  await showMenu(ctx, ctx.chat.id);
});
shiftsRichComposer.hears("📅 График", async (ctx, next) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const session = await getSession(user.id);
  if (session && session.step !== SessionStep.IDLE) { await ctx.reply("Сначала завершите или отмените текущий сценарий."); return; }
  await showMenu(ctx, ctx.chat.id);
});
shiftsRichComposer.callbackQuery("menu:shifts", async (ctx, next) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const session = await getSession(user.id);
  if (session && session.step !== SessionStep.IDLE) { await ctx.reply("Сначала завершите или отмените текущий сценарий."); return; }
  await showMenu(ctx, ctx.callbackQuery.message!.chat.id, true);
});
shiftsRichComposer.callbackQuery("shift:rich:noop", async (ctx) => { await ctx.answerCallbackQuery(); });
shiftsRichComposer.callbackQuery("shift:rich:cancel", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const current = await active(ctx, user.id);
  if (!current) { await ctx.answerCallbackQuery({ text: "Этот сценарий уже неактуален.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  await deletePendingInputMessages(ctx.api, user.id, current.draft.richChatId!, undefined);
  await clearSession(user.id);
  await editCard(ctx, current.draft, card("Действие отменено", [], [[{ text: "⬅️ К графику", data: "menu:shifts" }]]));
});
shiftsRichComposer.callbackQuery("shift:rich:manual:start", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const session = await getSession(user.id);
  if (session && session.step !== SessionStep.IDLE) { await ctx.reply("Сначала завершите или отмените текущий сценарий."); return; }
  if (user.timezone === DEFAULT_TIMEZONE) { await ctx.reply("Сначала укажите часовой пояс командой /settimezone Europe/Amsterdam."); return; }
  const month = DateTime.now().setZone(user.timezone).startOf("month");
  await startFlow(ctx, user.id, { flow: "manual", dates: [], calendarMonth: month.toFormat("yyyy-MM-01") }, SessionStep.SHIFT_MANUAL_AWAITING_TIME, calendarCard(month, []));
});
shiftsRichComposer.callbackQuery(/^shift:rich:manual:month:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), current = await active(ctx, user.id);
  if (!current || current.draft.flow !== "manual") { await ctx.answerCallbackQuery({ text: "Календарь уже неактуален.", show_alert: true }); return; }
  const month = DateTime.fromISO(ctx.match[1]!, { zone: user.timezone }).startOf("month");
  if (!month.isValid) { await ctx.answerCallbackQuery({ text: "Некорректный месяц.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  const draft = { ...current.draft, calendarMonth: month.toFormat("yyyy-MM-01") };
  await setSessionStep(user.id, SessionStep.SHIFT_MANUAL_AWAITING_TIME, draft);
  await editCard(ctx, draft, calendarCard(month, draft.dates ?? []));
});
shiftsRichComposer.callbackQuery(/^shift:rich:manual:date:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), current = await active(ctx, user.id);
  if (!current || current.draft.flow !== "manual") { await ctx.answerCallbackQuery({ text: "Календарь уже неактуален.", show_alert: true }); return; }
  const date = DateTime.fromISO(ctx.match[1]!, { zone: user.timezone });
  if (!date.isValid) { await ctx.answerCallbackQuery({ text: "Некорректная дата.", show_alert: true }); return; }
  const dates = new Set(current.draft.dates ?? []), iso = date.toISODate()!;
  dates.has(iso) ? dates.delete(iso) : dates.add(iso);
  const draft = { ...current.draft, dates: [...dates].sort() };
  const month = DateTime.fromISO(draft.calendarMonth!, { zone: user.timezone }).startOf("month");
  await ctx.answerCallbackQuery();
  await setSessionStep(user.id, SessionStep.SHIFT_MANUAL_AWAITING_TIME, draft);
  await editCard(ctx, draft, calendarCard(month, draft.dates));
});
shiftsRichComposer.callbackQuery("shift:rich:manual:done", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), current = await active(ctx, user.id);
  if (!current || current.draft.flow !== "manual") { await ctx.answerCallbackQuery({ text: "Сценарий уже неактуален.", show_alert: true }); return; }
  if (!current.draft.dates?.length) { await ctx.answerCallbackQuery({ text: "Выберите хотя бы одну дату.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  await updateDraft(ctx, user.id, SessionStep.SHIFT_MANUAL_AWAITING_TIME, current.draft, "Введите время начала смены в формате HH:mm, например 14:00.");
});
shiftsRichComposer.callbackQuery("shift:rich:cycle:start", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), session = await getSession(user.id);
  if (session && session.step !== SessionStep.IDLE) { await ctx.reply("Сначала завершите или отмените текущий сценарий."); return; }
  if (user.timezone === DEFAULT_TIMEZONE) { await ctx.reply("Сначала укажите часовой пояс командой /settimezone Europe/Amsterdam."); return; }
  await startFlow(ctx, user.id, { flow: "cycle" }, SessionStep.SHIFT_CYCLE_AWAITING_WORK_DAYS, card("🔄 Повторяющийся график", ["Выберите готовый цикл или задайте свой."], [
    [{ text: "2/2", data: "shift:rich:cycle:preset:2:2" }, { text: "3/3", data: "shift:rich:cycle:preset:3:3" }, { text: "5/2", data: "shift:rich:cycle:preset:5:2" }],
    [{ text: "Другой цикл", data: "shift:rich:cycle:custom" }],
    cancelRow(),
  ]));
});
shiftsRichComposer.callbackQuery(/^shift:rich:cycle:preset:(\d+):(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), current = await active(ctx, user.id);
  if (!current || current.draft.flow !== "cycle") { await ctx.answerCallbackQuery({ text: "Сценарий уже неактуален.", show_alert: true }); return; }
  const workDays = Number(ctx.match[1]), offDays = Number(ctx.match[2]);
  await ctx.answerCallbackQuery();
  await updateDraft(ctx, user.id, SessionStep.SHIFT_CYCLE_AWAITING_START_DATE, { ...current.draft, workDays, offDays }, "Введите первую рабочую дату в формате DD.MM.YYYY.");
});
shiftsRichComposer.callbackQuery("shift:rich:cycle:custom", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), current = await active(ctx, user.id);
  if (!current || current.draft.flow !== "cycle") { await ctx.answerCallbackQuery({ text: "Сценарий уже неактуален.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  await updateDraft(ctx, user.id, SessionStep.SHIFT_CYCLE_AWAITING_WORK_DAYS, current.draft, "Сколько рабочих дней подряд? Введите целое число от 1 до 31.");
});
shiftsRichComposer.callbackQuery("shift:list", async (ctx, next) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, listCard(await listUpcomingShifts(user.id), user.timezone, 0));
});
shiftsRichComposer.callbackQuery(/^shift:rich:list:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const page = listPageFromCallback(ctx.match[1]!);
  const shifts = await listUpcomingShifts(user.id);
  const totalPages = Math.max(1, Math.ceil(shifts.length / 8));
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, listCard(shifts, user.timezone, Math.min(page, totalPages - 1)));
});
shiftsRichComposer.callbackQuery(/^shift:rich:detail:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), shift = await getOwnedShift(user.id, Number(ctx.match[1]));
  if (!shift || shift.startAt <= new Date()) { await ctx.answerCallbackQuery({ text: "Смена уже недоступна.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  const start = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(user.timezone).toFormat("dd.MM.yyyy HH:mm");
  const end = shift.endAt ? DateTime.fromJSDate(shift.endAt, { zone: "utc" }).setZone(user.timezone).toFormat("dd.MM.yyyy HH:mm") : "не задано";
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, card("📅 Смена", [
    shift.name ? "Название: " + shift.name : "Название не задано",
    "Начало: " + start,
    "Окончание: " + end,
    shift.cycleGroupId ? "Эта смена входит в циклический график." : "Обычная смена.",
  ], [
    [{ text: "✏️ Изменить", data: "shift:rich:edit:" + shift.id }, { text: "🗑 Удалить", data: "shift:rich:delete:" + shift.id, style: "danger" }],
    ...(shift.cycleGroupId ? [[{ text: "🗑 Удалить весь график", data: "shift:rich:group:" + shift.cycleGroupId, style: "danger" as const }]] : []),
    [{ text: "⬅️ К списку", data: "shift:rich:list:0" }],
  ]));
});
shiftsRichComposer.callbackQuery(/^shift:rich:edit:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), shift = await getOwnedShift(user.id, Number(ctx.match[1]));
  if (!shift || shift.startAt <= new Date()) { await ctx.answerCallbackQuery({ text: "Смена уже недоступна для изменения.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  const chatId = ctx.callbackQuery.message!.chat.id, messageId = ctx.callbackQuery.message!.message_id;
  const draft: Draft = { flow: "edit", editShiftId: shift.id, richChatId: chatId, richMessageId: messageId };
  await setSessionStep(user.id, SessionStep.SHIFT_MANUAL_AWAITING_TIME, draft);
  await ctx.api.editMessageText(chatId, messageId, card("✏️ Изменение смены", ["Введите новую дату и время начала в формате DD.MM.YYYY HH:mm, например 25.09.2026 14:00."], [cancelRow()]));
});
shiftsRichComposer.callbackQuery(/^shift:rich:delete:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), shift = await getOwnedShift(user.id, Number(ctx.match[1]));
  if (!shift || shift.startAt <= new Date()) { await ctx.answerCallbackQuery({ text: "Смена уже недоступна для удаления.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  const local = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(user.timezone).toFormat("dd.MM.yyyy HH:mm");
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, card("🗑 Удалить смену?", [((shift.name ? shift.name + " — " : "") + local) + "?"], [
    [{ text: "✅ Да, удалить", data: "shift:rich:delete:confirm:" + shift.id, style: "danger" }, { text: "❌ Нет", data: "shift:rich:detail:" + shift.id }],
  ]));
});
shiftsRichComposer.callbackQuery(/^shift:rich:delete:confirm:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), deleted = await deleteShift(user.id, Number(ctx.match[1]));
  await ctx.answerCallbackQuery({ text: deleted ? "Смена удалена." : "Смена уже недоступна." });
  const shifts = await listUpcomingShifts(user.id);
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, listCard(shifts, user.timezone, 0));
});
shiftsRichComposer.callbackQuery(/^shift:rich:group:([a-f0-9-]+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), groupId = ctx.match[1]!;
  const shifts = await listUpcomingShiftsInGroup(user.id, groupId);
  if (!shifts.length) { await ctx.answerCallbackQuery({ text: "Будущие смены графика не найдены.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, card("🗑 Удалить циклический график?", [
    "Будут удалены все будущие смены этого графика (" + shifts.length + " шт.) и их будущие напоминания. Обычные смены останутся.",
  ], [[{ text: "✅ Удалить график", data: "shift:rich:group:confirm:" + groupId, style: "danger" }, { text: "❌ Нет", data: "shift:rich:list:0" }]]));
});
shiftsRichComposer.callbackQuery(/^shift:rich:group:confirm:([a-f0-9-]+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), deleted = await deleteShiftGroup(user.id, ctx.match[1]!);
  await ctx.answerCallbackQuery({ text: "Удалено смен: " + deleted });
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, listCard(await listUpcomingShifts(user.id), user.timezone, 0));
});
shiftsRichComposer.callbackQuery("shift:rich:groups:delete", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const shifts = (await listUpcomingShifts(user.id)).filter((item) => Boolean(item.cycleGroupId));
  if (!shifts.length) { await ctx.answerCallbackQuery({ text: "Повторяющихся будущих смен нет." }); return; }
  await ctx.answerCallbackQuery();
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, card("🗑 Удалить все повторяющиеся смены?", [
    "Будут удалены " + shifts.length + " будущих смен, созданных циклическими графиками, и их будущие напоминания. Ручные смены останутся.",
  ], [[{ text: "✅ Удалить все", data: "shift:rich:groups:delete:confirm", style: "danger" }, { text: "❌ Нет", data: "shift:rich:list:0" }]]));
});
shiftsRichComposer.callbackQuery("shift:rich:groups:delete:confirm", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id)), deleted = await deleteAllShiftGroups(user.id);
  await ctx.answerCallbackQuery({ text: "Удалено смен: " + deleted });
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id, ctx.callbackQuery.message!.message_id, listCard(await listUpcomingShifts(user.id), user.timezone, 0));
});

export async function handleShiftRichTextInput(ctx: any, userId: number): Promise<boolean> {
  const session = await getSession(userId);
  if (!session || session.step === SessionStep.IDLE) return false;
  const draft = draftOf(session);
  if (!draft.richChatId || !draft.richMessageId) return false;
  if (ctx.chat?.id !== draft.richChatId) return true;
  const text = ctx.message?.text?.trim();
  if (!text) return false;
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const prompt = async (step: string, nextDraft: Draft, message: string) => {
    await setSessionStep(userId, step as any, nextDraft);
    await ctx.api.editMessageText(draft.richChatId!, draft.richMessageId!, card("📅 График работы", [...(nextDraft.accepted ?? []), message], [cancelRow()]));
    await deletePendingInputMessages(ctx.api, userId, ctx.chat.id, ctx.message.message_id);
  };
  const reject = async (message: string) => {
    await trackPendingInputMessage(userId, ctx.chat.id, ctx.message.message_id);
    await ctx.api.editMessageText(draft.richChatId!, draft.richMessageId!, card("📅 График работы", [...(draft.accepted ?? []), "⚠️ " + message, "Исправьте значение и отправьте его ещё раз."], [cancelRow()]));
  };
  if (text.startsWith("/")) return false;
  if (session.step === SessionStep.SHIFT_MANUAL_AWAITING_TIME && draft.flow === "edit" && draft.editShiftId) {
    if (!draft.pendingStarts?.length) {
      const match = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})$/.exec(text);
      const date = parseDate(text.split(" ")[0] ?? "", user.timezone), time = parseTime(text.split(" ")[1] ?? "");
      if (!match || !date || !time) { await reject("Неверный формат. Используйте DD.MM.YYYY HH:mm."); return true; }
      const start = shiftStart(date, time);
      await prompt(SessionStep.SHIFT_MANUAL_AWAITING_TIME, { ...draft, pendingStarts: [start.toISOString()], accepted: [...(draft.accepted ?? []), "Дата и время начала — Приняты: " + text] }, "Введите новое время окончания смены (HH:mm). Для смены через полночь укажите время следующего дня.");
      return true;
    }
    const endTime = parseTime(text), startAt = new Date(draft.pendingStarts[0]!);
    if (!endTime) { await reject("Неверное время. Используйте HH:mm."); return true; }
    const startLocal = DateTime.fromJSDate(startAt, { zone: "utc" }).setZone(user.timezone);
    const endAt = shiftEnd(startLocal.startOf("day"), endTime, startAt);
    await prompt(SessionStep.SHIFT_EDIT_AWAITING_NAME, { ...draft, pendingEnds: [endAt.toISOString()], accepted: [...(draft.accepted ?? []), "Время окончания — Установлено: " + text] }, "Введите новое название смены (до 100 символов). Отправьте - без названия.");
    return true;
  }
  if (session.step === SessionStep.SHIFT_MANUAL_AWAITING_TIME && draft.flow === "manual") {
    if (!draft.time) {
      const time = parseTime(text);
      if (!time) { await reject("Неверное время начала. Используйте HH:mm, например 14:00."); return true; }
      const starts = (draft.dates ?? []).map((iso) => shiftStart(DateTime.fromISO(iso, { zone: user.timezone }), time));
      await prompt(SessionStep.SHIFT_MANUAL_AWAITING_TIME, { ...draft, time: text, pendingStarts: starts.map((date) => date.toISOString()), accepted: [...(draft.accepted ?? []), "Время начала — Установлено: " + text] }, "Введите время окончания смены (HH:mm). Для смены через полночь укажите время следующего дня.");
      return true;
    }
    const time = parseTime(text);
    if (!time) { await reject("Неверное время окончания. Используйте HH:mm."); return true; }
    const starts = (draft.pendingStarts ?? []).map((value) => new Date(value));
    const ends = starts.map((start) => shiftEnd(DateTime.fromJSDate(start, { zone: "utc" }).setZone(user.timezone).startOf("day"), time, start));
    await prompt(SessionStep.SHIFT_MANUAL_AWAITING_NAME, { ...draft, pendingEnds: ends.map((date) => date.toISOString()), accepted: [...(draft.accepted ?? []), "Время окончания — Установлено: " + text] }, "Введите название смены (до 100 символов). Отправьте - без названия.");
    return true;
  }
  if (session.step === SessionStep.SHIFT_MANUAL_AWAITING_NAME || session.step === SessionStep.SHIFT_EDIT_AWAITING_NAME) {
    const name = parseName(text);
    if (name === undefined) { await reject("Название должно содержать от 1 до 100 символов. Отправьте - без названия."); return true; }
    const starts = (draft.pendingStarts ?? []).map((value) => new Date(value));
    const ends = (draft.pendingEnds ?? []).map((value) => new Date(value));
    try {
      if (draft.flow === "edit" && draft.editShiftId && starts[0] && ends[0]) {
        const updated = await updateShift(userId, draft.editShiftId, starts[0], ends[0], user.timezone, name);
        await deletePendingInputMessages(ctx.api, userId, ctx.chat.id, ctx.message.message_id);
        await clearSession(userId);
        await ctx.api.editMessageText(draft.richChatId, draft.richMessageId, card(updated ? "✅ Смена изменена" : "Смена недоступна", updated ? [name ?? "Название удалено."] : ["Смена уже началась или не найдена."], [[{ text: "📋 Мои смены", data: "shift:rich:list:0" }, { text: "⬅️ К графику", data: "menu:shifts" }]]));
      } else {
        if (!starts.length || starts.length !== ends.length) throw new Error("Не удалось собрать параметры смен.");
        await createShifts(userId, starts, ends, user.timezone, name);
        await deletePendingInputMessages(ctx.api, userId, ctx.chat.id, ctx.message.message_id);
        await clearSession(userId);
        await ctx.api.editMessageText(draft.richChatId, draft.richMessageId, card("✅ Смены созданы", ["Создано смен: " + starts.length + (name ? ". Название: " + name : "."), "Для будущих смен установлены напоминания за 6, 4, 2 часа и в момент начала."], [[{ text: "📋 Мои смены", data: "shift:rich:list:0" }, { text: "⬅️ К графику", data: "menu:shifts" }]]));
      }
    } catch (error) { await ctx.reply("Не удалось сохранить смены: " + (error instanceof Error ? error.message : "ошибка")); }
    return true;
  }
  if (session.step === SessionStep.SHIFT_CYCLE_AWAITING_WORK_DAYS) {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1 || n > 31) { await reject("Введите целое число рабочих дней от 1 до 31."); return true; }
    await prompt(SessionStep.SHIFT_CYCLE_AWAITING_OFF_DAYS, { ...draft, workDays: n, accepted: [...(draft.accepted ?? []), "Рабочих дней — Принято: " + n] }, "Сколько выходных дней подряд? Введите число от 1 до 31.");
    return true;
  }
  if (session.step === SessionStep.SHIFT_CYCLE_AWAITING_OFF_DAYS) {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1 || n > 31) { await reject("Введите целое число выходных дней от 1 до 31."); return true; }
    await prompt(SessionStep.SHIFT_CYCLE_AWAITING_START_DATE, { ...draft, offDays: n, accepted: [...(draft.accepted ?? []), "Выходных дней — Принято: " + n] }, "Введите первую рабочую дату в формате DD.MM.YYYY.");
    return true;
  }
  if (session.step === SessionStep.SHIFT_CYCLE_AWAITING_START_DATE) {
    const date = parseDate(text, user.timezone);
    if (!date) { await reject("Неверная дата. Используйте DD.MM.YYYY."); return true; }
    await prompt(SessionStep.SHIFT_CYCLE_AWAITING_TIME, { ...draft, firstDate: date.toISODate()!, accepted: [...(draft.accepted ?? []), "Первая рабочая дата — Принята: " + text] }, "Введите время начала смены (HH:mm).");
    return true;
  }
  if (session.step === SessionStep.SHIFT_CYCLE_AWAITING_TIME) {
    if (!draft.time) {
      if (!parseTime(text)) { await reject("Неверное время начала. Используйте HH:mm."); return true; }
      await prompt(SessionStep.SHIFT_CYCLE_AWAITING_TIME, { ...draft, time: text, accepted: [...(draft.accepted ?? []), "Время начала — Установлено: " + text] }, "Введите время окончания смены (HH:mm).");
      return true;
    }
    if (!parseTime(text)) { await reject("Неверное время окончания. Используйте HH:mm."); return true; }
    await prompt(SessionStep.SHIFT_CYCLE_AWAITING_END_DATE, { ...draft, endTime: text, accepted: [...(draft.accepted ?? []), "Время окончания — Установлено: " + text] }, "До какой даты создать график? Введите DD.MM.YYYY.");
    return true;
  }
  if (session.step === SessionStep.SHIFT_CYCLE_AWAITING_END_DATE) {
    const endDate = parseDate(text, user.timezone);
    const first = draft.firstDate ? DateTime.fromISO(draft.firstDate, { zone: user.timezone }).startOf("day") : null;
    const startTime = draft.time ? parseTime(draft.time) : null, endTime = draft.endTime ? parseTime(draft.endTime) : null;
    if (!endDate || !first?.isValid || !startTime || !endTime || !draft.workDays || !draft.offDays) { await reject("Не удалось собрать параметры графика. Отмените сценарий и начните заново."); return true; }
    if (endDate < first) { await reject("Дата окончания не может быть раньше первой рабочей даты."); return true; }
    const starts: Date[] = [], ends: Date[] = [], cycle = draft.workDays + draft.offDays;
    for (let cursor = first; cursor <= endDate; cursor = cursor.plus({ days: 1 })) {
      if (Math.floor(cursor.diff(first, "days").days) % cycle < draft.workDays) {
        const start = shiftStart(cursor, startTime); starts.push(start); ends.push(shiftEnd(cursor, endTime, start));
      }
      if (starts.length > 366) break;
    }
    if (!starts.length) { await reject("В выбранном периоде нет рабочих смен."); return true; }
    await prompt(SessionStep.SHIFT_CYCLE_AWAITING_NAME, { ...draft, pendingStarts: starts.map((date) => date.toISOString()), pendingEnds: ends.map((date) => date.toISOString()), accepted: [...(draft.accepted ?? []), "Дата окончания графика — Принята: " + text] }, "Введите название смены для всего графика (до 100 символов). Отправьте - без названия.");
    return true;
  }
  if (session.step === SessionStep.SHIFT_CYCLE_AWAITING_NAME) {
    const name = parseName(text);
    if (name === undefined) { await reject("Название должно содержать от 1 до 100 символов. Отправьте - без названия."); return true; }
    const starts = (draft.pendingStarts ?? []).map((value) => new Date(value)), ends = (draft.pendingEnds ?? []).map((value) => new Date(value));
    if (!starts.length || starts.length !== ends.length) { await reject("Не удалось собрать параметры графика. Отмените сценарий и начните заново."); return true; }
    const groupId = crypto.randomUUID();
    try {
      await createShifts(userId, starts, ends, user.timezone, name, groupId);
      await deletePendingInputMessages(ctx.api, userId, ctx.chat.id, ctx.message.message_id);
      await clearSession(userId);
      await ctx.api.editMessageText(draft.richChatId, draft.richMessageId, card("✅ Повторяющийся график создан", [
        "Цикл: " + draft.workDays + "/" + draft.offDays,
        "Рабочих смен: " + starts.length + (name ? "\nНазвание: " + name : ""),
        "Для будущих смен установлены напоминания за 6, 4, 2 часа и в момент начала.",
      ], [[{ text: "🗑 Удалить весь график", data: "shift:rich:group:" + groupId, style: "danger" }], [{ text: "📋 Мои смены", data: "shift:rich:list:0" }, { text: "⬅️ К графику", data: "menu:shifts" }]]));
    } catch (error) { await ctx.reply("Не удалось создать график: " + (error instanceof Error ? error.message : "ошибка")); }
    return true;
  }
  return false;
}
