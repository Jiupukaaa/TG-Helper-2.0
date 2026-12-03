import { DateTime } from "luxon";
import { listShiftsInRange } from "@/services/shiftsService";

export async function freeTimeReport(userId: number, timezone: string, startDate: DateTime, endDate: DateTime): Promise<string> {
  const rangeStart = startDate.startOf("day");
  const rangeEnd = endDate.plus({ days: 1 }).startOf("day");
  const shifts = await listShiftsInRange(userId, rangeStart.toJSDate(), rangeEnd.toJSDate());
  const lines: string[] = [];
  let totalMinutes = 0;
  let incompleteDays = 0;
  for (let day = rangeStart; day < rangeEnd; day = day.plus({ days: 1 })) {
    const dayStart = day.toMillis();
    const dayEnd = day.plus({ days: 1 }).toMillis();
    const daily = shifts.filter((shift) => shift.startAt.getTime() < dayEnd && (!shift.endAt || shift.endAt.getTime() > dayStart));
    if (daily.some((shift) => !shift.endAt)) {
      incompleteDays += 1;
      lines.push(`⚠️ ${day.toFormat("dd.MM.yyyy")}: есть смена без указанного окончания — расчёт за этот день неполный.`);
      continue;
    }
    const busy = daily
      .filter((shift) => shift.endAt)
      .map((shift) => ({ start: Math.max(dayStart, shift.startAt.getTime()), end: Math.min(dayEnd, shift.endAt!.getTime()) }))
      .filter((interval) => interval.end > interval.start)
      .sort((a, b) => a.start - b.start);
    const merged: { start: number; end: number }[] = [];
    for (const interval of busy) {
      const last = merged[merged.length - 1];
      if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
      else merged.push({ ...interval });
    }
    const free: { start: number; end: number }[] = [];
    let cursor = dayStart;
    for (const interval of merged) {
      if (interval.start > cursor) free.push({ start: cursor, end: interval.start });
      cursor = Math.max(cursor, interval.end);
    }
    if (cursor < dayEnd) free.push({ start: cursor, end: dayEnd });
    const minutes = free.reduce((sum, interval) => sum + Math.round((interval.end - interval.start) / 60000), 0);
    totalMinutes += minutes;
    const periods = free.map((interval) => {
      const from = DateTime.fromMillis(interval.start, { zone: "utc" }).setZone(timezone).toFormat("HH:mm");
      const to = DateTime.fromMillis(interval.end, { zone: "utc" }).setZone(timezone).toFormat("HH:mm");
      const duration = (interval.end - interval.start) / 3600000;
      return `${from}–${to} (${duration.toFixed(1)} ч)`;
    });
    lines.push(`📅 ${day.toFormat("dd.MM.yyyy")} — ${(minutes / 60).toFixed(1)} ч свободно${periods.length ? `\n${periods.join(", ")}` : "\nСвободных интервалов нет"}`);
  }
  const totalLabel = incompleteDays ? `Итого по рассчитанным дням (ещё ${incompleteDays} дн. без времени окончания):` : "Всего:";
  return `🕒 Свободное время с ${rangeStart.toFormat("dd.MM.yyyy")} по ${endDate.toFormat("dd.MM.yyyy")}\n\n${lines.join("\n\n")}\n\n${totalLabel} ${(totalMinutes / 60).toFixed(1)} ч.`;
}
