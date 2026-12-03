import { Composer } from "grammy";
import type { InputRichBlock, InputRichMessage } from "grammy/types";
import { DateTime } from "luxon";
import { SessionStep } from "@/db/types";
import { getOrCreateUser, getSession, setSessionStep, clearSession } from "@/bot/session";
import { freeTimeReport } from "@/bot/commands/shiftReports";

export const freeTimeRichComposer = new Composer();
type FreeDraft = {
  freeMode?: "single" | "range";
  freeStartDate?: string;
  freeEndDate?: string;
  calendarMonth?: string;
  richChatId?: number;
  richMessageId?: number;
};

function draftOf(session: any): FreeDraft {
  return (session?.draft as FreeDraft | null) ?? {};
}

function buttons(labels: Array<{ text: string; data: string; style?: "success" | "danger" }>): InputRichBlock {
  return {
    type: "buttons",
    buttons: labels.map((item) => ({
      text: item.text,
      callback_data: item.data,
      ...(item.style ? { style: item.style } : {}),
    })),
    align: "center",
  };
}

function modeCard(): InputRichMessage {
  return {
    blocks: [
      { type: "heading", size: 2, text: "🕒 Свободное время" },
      { type: "paragraph", text: "Как рассчитать свободное время?" },
      buttons([
        { text: "📅 Одна дата", data: "shift:free:rich:mode:single" },
        { text: "📆 Период дат", data: "shift:free:rich:mode:range" },
      ]),
      buttons([{ text: "❌ Отмена", data: "shift:free:rich:cancel", style: "danger" }]),
    ],
  };
}

function calendarCard(month: DateTime, draft: FreeDraft, timezone: string): InputRichMessage {
  const prompt = draft.freeMode === "single"
    ? "Выберите дату для расчёта свободного времени."
    : draft.freeStartDate
      ? `Начало периода: ${DateTime.fromISO(draft.freeStartDate, { zone: timezone }).toFormat("dd.MM.yyyy")}. Теперь выберите дату окончания.`
      : "Выберите дату начала периода.";
  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: "🕒 Свободное время" },
    { type: "paragraph", text: prompt },
    buttons([
      { text: "‹", data: `shift:free:rich:month:${month.minus({ months: 1 }).toFormat("yyyy-MM-01")}` },
      { text: month.toFormat("LLLL yyyy"), data: "shift:free:rich:noop" },
      { text: "›", data: `shift:free:rich:month:${month.plus({ months: 1 }).toFormat("yyyy-MM-01")}` },
    ]),
    { type: "paragraph", text: "Пн　Вт　Ср　Чт　Пт　Сб　Вс" },
  ];
  let week: Array<{ text: string; data: string }> = [];
  for (let i = 1; i < month.startOf("month").weekday; i++) {
    week.push({ text: "·", data: "shift:free:rich:noop" });
  }
  for (let day = 1; day <= (month.daysInMonth ?? 0); day++) {
    const date = month.set({ day });
    const iso = date.toFormat("yyyy-MM-dd");
    const selected = iso === draft.freeStartDate || iso === draft.freeEndDate;
    week.push({ text: selected ? `🟢${day}` : String(day), data: `shift:free:rich:date:${iso}` });
    if (date.weekday === 7) {
      blocks.push(buttons(week));
      week = [];
    }
  }
  if (week.length) {
    while (week.length < 7) week.push({ text: "·", data: "shift:free:rich:noop" });
    blocks.push(buttons(week));
  }
  blocks.push(buttons([{ text: "❌ Отмена", data: "shift:free:rich:cancel", style: "danger" }]));
  return { blocks };
}

function confirmationCard(startDate: string, endDate: string, timezone: string): InputRichMessage {
  const start = DateTime.fromISO(startDate, { zone: timezone });
  const end = DateTime.fromISO(endDate, { zone: timezone });
  return {
    blocks: [
      { type: "heading", size: 2, text: "🕒 Проверьте период" },
      { type: "paragraph", text: `С ${start.toFormat("dd.MM.yyyy")} по ${end.toFormat("dd.MM.yyyy")}. Подтвердить расчёт свободного времени?` },
      buttons([{ text: "✅ Подтвердить", data: "shift:free:rich:confirm", style: "success" }]),
      buttons([
        { text: "✏️ Изменить даты", data: "shift:free:rich:change" },
        { text: "❌ Отмена", data: "shift:free:rich:cancel", style: "danger" },
      ]),
    ],
  };
}

function resultCard(report: string): InputRichMessage {
  return {
    blocks: [
      { type: "heading", size: 2, text: "🕒 Результат расчёта" },
      { type: "paragraph", text: report },
      buttons([
        { text: "↩️ К графику", data: "menu:shifts" },
        { text: "🔄 Новый расчёт", data: "shift:free:rich:restart" },
      ]),
    ],
  };
}

function cancelledCard(): InputRichMessage {
  return {
    blocks: [
      { type: "heading", size: 2, text: "Выбор отменён" },
      buttons([{ text: "⬅️ К графику", data: "menu:shifts" }]),
    ],
  };
}

async function getActiveDraft(ctx: any, userId: number): Promise<{ draft: FreeDraft; timezone: string } | null> {
  const session = await getSession(userId);
  const draft = draftOf(session);
  const message = ctx.callbackQuery?.message;
  if (
    session?.step !== SessionStep.SHIFT_FREE_TIME_SELECTING ||
    !message ||
    draft.richChatId !== message.chat.id ||
    draft.richMessageId !== message.message_id
  ) return null;
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  return { draft, timezone: user.timezone };
}

async function editCalendar(ctx: any, userId: number, draft: FreeDraft, timezone: string, monthIso?: string) {
  const month = DateTime.fromISO(
    monthIso ?? draft.calendarMonth ?? DateTime.now().setZone(timezone).toFormat("yyyy-MM-01"),
    { zone: timezone },
  ).startOf("month");
  if (!month.isValid) throw new Error("Invalid calendar month");
  const nextDraft = { ...draft, calendarMonth: month.toFormat("yyyy-MM-01") };
  await setSessionStep(userId, SessionStep.SHIFT_FREE_TIME_SELECTING, nextDraft);
  await ctx.api.editMessageText(
    draft.richChatId!,
    draft.richMessageId!,
    calendarCard(month, nextDraft, timezone),
  );
}

freeTimeRichComposer.callbackQuery("shift:free:rich:start", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const current = await getSession(user.id);
  if (current && current.step !== SessionStep.IDLE) {
    await ctx.reply("Сначала завершите или отмените текущий сценарий. Затем откройте «Свободное время» снова.");
    return;
  }
  const message = ctx.callbackQuery.message;
  if (!message) return;
  const draft: FreeDraft = { richChatId: message.chat.id, richMessageId: message.message_id };
  try {
    // Reuse the current schedule menu message instead of sending a second message.
    await ctx.api.editMessageText(message.chat.id, message.message_id, modeCard());
    await setSessionStep(user.id, SessionStep.SHIFT_FREE_TIME_SELECTING, draft);
  } catch (error) {
    console.error("Could not start Rich free-time flow:", error instanceof Error ? error.message : String(error));
    await clearSession(user.id);
    await ctx.reply("Не удалось открыть расчёт свободного времени. Попробуйте ещё раз.");
  }
});

freeTimeRichComposer.callbackQuery(/^shift:free:rich:mode:(single|range)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const active = await getActiveDraft(ctx, user.id);
  if (!active) {
    await ctx.answerCallbackQuery({ text: "Этот выбор уже неактуален. Откройте расчёт заново.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery();
  const month = DateTime.now().setZone(active.timezone).startOf("month");
  const draft: FreeDraft = { ...active.draft, freeMode: ctx.match[1] as "single" | "range", freeStartDate: undefined, freeEndDate: undefined };
  await editCalendar(ctx, user.id, draft, active.timezone, month.toFormat("yyyy-MM-01"));
});

freeTimeRichComposer.callbackQuery("shift:free:rich:noop", async (ctx) => {
  await ctx.answerCallbackQuery();
});

freeTimeRichComposer.callbackQuery(/^shift:free:rich:month:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const active = await getActiveDraft(ctx, user.id);
  if (!active) {
    await ctx.answerCallbackQuery({ text: "Этот календарь уже неактуален.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery();
  await editCalendar(ctx, user.id, active.draft, active.timezone, ctx.match[1]);
});

freeTimeRichComposer.callbackQuery(/^shift:free:rich:date:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const active = await getActiveDraft(ctx, user.id);
  if (!active) {
    await ctx.answerCallbackQuery({ text: "Этот календарь уже неактуален.", show_alert: true });
    return;
  }
  const { draft, timezone } = active;
  const selected = DateTime.fromISO(ctx.match[1]!, { zone: timezone }).startOf("day");
  if (!selected.isValid || !draft.freeMode) {
    await ctx.answerCallbackQuery({ text: "Сценарий выбора даты устарел. Откройте раздел заново.", show_alert: true });
    return;
  }
  if (draft.freeMode === "single") {
    await ctx.answerCallbackQuery();
    const report = await freeTimeReport(user.id, timezone, selected, selected);
    await clearSession(user.id);
    await ctx.api.editMessageText(draft.richChatId!, draft.richMessageId!, resultCard(report));
    return;
  }
  if (!draft.freeStartDate) {
    await ctx.answerCallbackQuery();
    await editCalendar(ctx, user.id, { ...draft, freeStartDate: selected.toISODate()!, freeEndDate: undefined }, timezone);
    return;
  }
  const start = DateTime.fromISO(draft.freeStartDate, { zone: timezone }).startOf("day");
  if (selected < start) {
    await ctx.answerCallbackQuery({ text: "Дата окончания не может быть раньше начала.", show_alert: true });
    return;
  }
  if (selected.diff(start, "days").days > 365) {
    await ctx.answerCallbackQuery({ text: "Период не должен превышать 366 дней.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery();
  const endDate = selected.toISODate()!;
  const nextDraft = { ...draft, freeEndDate: endDate };
  await setSessionStep(user.id, SessionStep.SHIFT_FREE_TIME_SELECTING, nextDraft);
  await ctx.api.editMessageText(draft.richChatId!, draft.richMessageId!, confirmationCard(draft.freeStartDate, endDate, timezone));
});

freeTimeRichComposer.callbackQuery("shift:free:rich:change", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const active = await getActiveDraft(ctx, user.id);
  if (!active) {
    await ctx.answerCallbackQuery({ text: "Этот выбор уже неактуален.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery();
  await editCalendar(ctx, user.id, { ...active.draft, freeStartDate: undefined, freeEndDate: undefined }, active.timezone);
});

freeTimeRichComposer.callbackQuery("shift:free:rich:confirm", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const active = await getActiveDraft(ctx, user.id);
  if (!active) {
    await ctx.answerCallbackQuery({ text: "Этот выбор уже неактуален.", show_alert: true });
    return;
  }
  const { draft, timezone } = active;
  const start = draft.freeStartDate ? DateTime.fromISO(draft.freeStartDate, { zone: timezone }).startOf("day") : null;
  const end = draft.freeEndDate ? DateTime.fromISO(draft.freeEndDate, { zone: timezone }).startOf("day") : null;
  if (!start?.isValid || !end?.isValid || end < start || end.diff(start, "days").days > 365) {
    await ctx.answerCallbackQuery({ text: "Выбранный период некорректен. Выберите даты заново.", show_alert: true });
    await editCalendar(ctx, user.id, { ...draft, freeStartDate: undefined, freeEndDate: undefined }, timezone);
    return;
  }
  await ctx.answerCallbackQuery();
  const report = await freeTimeReport(user.id, timezone, start, end);
  await clearSession(user.id);
  await ctx.api.editMessageText(draft.richChatId!, draft.richMessageId!, resultCard(report));
});

freeTimeRichComposer.callbackQuery("shift:free:rich:cancel", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const active = await getActiveDraft(ctx, user.id);
  if (!active) {
    await ctx.answerCallbackQuery({ text: "Этот выбор уже неактуален.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery();
  await clearSession(user.id);
  await ctx.api.editMessageText(active.draft.richChatId!, active.draft.richMessageId!, cancelledCard());
});

freeTimeRichComposer.callbackQuery("shift:free:rich:restart", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const message = ctx.callbackQuery.message;
  if (!message) return;
  const current = await getSession(user.id);
  if (current && current.step !== SessionStep.IDLE) {
    await ctx.answerCallbackQuery({ text: "Сначала завершите текущий сценарий.", show_alert: true });
    return;
  }
  const draft: FreeDraft = { richChatId: message.chat.id, richMessageId: message.message_id };
  await setSessionStep(user.id, SessionStep.SHIFT_FREE_TIME_SELECTING, draft);
  await ctx.api.editMessageText(message.chat.id, message.message_id, modeCard());
});
