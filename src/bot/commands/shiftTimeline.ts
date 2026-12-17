import { Composer } from "grammy";
import { DateTime } from "luxon";
import { getOrCreateUser } from "@/bot/session";
import { listShiftsInRange } from "@/services/shiftsService";

export const shiftTimelineComposer = new Composer();

type TimelineShift = {
  startAt: Date;
  endAt: Date | null;
  name: string | null;
};

type DayData = {
  date: string;
  label: string;
  intervals: Array<{ start: number; end: number; name: string }>;
  free: Array<{ start: number; end: number }>;
};

function clock(minutes: number): string {
  const value = Math.max(0, Math.min(1440, minutes));
  return value === 1440 ? "24:00" : `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
}

function makeDayData(date: DateTime, shifts: TimelineShift[], timezone: string): DayData {
  const dayStart = date.startOf("day");
  const dayEnd = dayStart.plus({ days: 1 });
  const intervals = shifts.flatMap((shift) => {
    const start = DateTime.fromJSDate(shift.startAt, { zone: "utc" }).setZone(timezone);
    const end = shift.endAt
      ? DateTime.fromJSDate(shift.endAt, { zone: "utc" }).setZone(timezone)
      : dayEnd;
    if (end <= dayStart || start >= dayEnd) return [];
    const clippedStart = start < dayStart ? dayStart : start;
    const clippedEnd = end > dayEnd ? dayEnd : end;
    const startMinute = Math.max(0, Math.round(clippedStart.diff(dayStart, "minutes").minutes));
    const endMinute = Math.min(1440, Math.round(clippedEnd.diff(dayStart, "minutes").minutes));
    return endMinute > startMinute
      ? [{ start: startMinute, end: endMinute, name: shift.name?.trim() || "Работа" }]
      : [];
  }).sort((a, b) => a.start - b.start);

  const merged: Array<{ start: number; end: number }> = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else merged.push({ start: interval.start, end: interval.end });
  }
  const free: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const interval of merged) {
    if (interval.start > cursor) free.push({ start: cursor, end: interval.start });
    cursor = Math.max(cursor, interval.end);
  }
  if (cursor < 1440) free.push({ start: cursor, end: 1440 });

  return {
    date: date.toISODate()!,
    label: date.setLocale("ru").toFormat("ccc, d LLLL"),
    intervals,
    free,
  };
}

function buildWidgetHtml(days: DayData[], timezone: string): string {
  const safeData = JSON.stringify({ days, timezone })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;padding:12px;font:14px sans-serif;color:var(--tg-theme-text-color);background:var(--tg-theme-bg-color)}
.top{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
button{border:0;border-radius:10px;padding:9px 13px;background:var(--tg-theme-secondary-bg-color);color:var(--tg-theme-text-color);font-size:14px}
#date{font-weight:700;text-align:center;flex:1;text-transform:capitalize}
.legend{display:flex;gap:14px;margin:8px 0 12px;color:var(--tg-theme-hint-color);font-size:12px}
.dot{display:inline-block;width:9px;height:9px;border-radius:3px;margin-right:5px}.freeDot{background:#269b69}.workDot{background:#64748b}
.timeline{display:flex;position:relative;height:600px;border-radius:10px;overflow:hidden;background:rgba(38,155,105,.13);border:1px solid var(--tg-theme-hint-color)}
.axis{width:45px;flex:none;position:relative;background:var(--tg-theme-secondary-bg-color);font-size:10px;color:var(--tg-theme-hint-color)}
.hour{height:25px;border-top:1px solid var(--tg-theme-hint-color);padding:2px 4px;opacity:.85}
.track{position:relative;flex:1;background:repeating-linear-gradient(to bottom,transparent 0,transparent 24px,var(--tg-theme-hint-color) 25px);background-size:100% 25px}
.work{position:absolute;left:4px;right:4px;border-radius:7px;background:#64748b;color:#fff;padding:4px 6px;overflow:hidden;font-size:12px;line-height:1.25;min-height:17px}
.work small{display:block;font-size:11px;opacity:.9;margin-top:2px}
.freeLabel{font-size:12px;color:var(--tg-theme-hint-color);margin:10px 0 4px}
#free{font-size:13px;line-height:1.55}
.nav{display:flex;gap:8px;align-items:center}
.note{font-size:11px;color:var(--tg-theme-hint-color);margin-top:10px}
</style></head><body>
<div class="top"><button id="prev">‹</button><div id="date"></div><button id="next">›</button></div>
<div class="legend"><span><i class="dot freeDot"></i>Свободно</span><span><i class="dot workDot"></i>Работа</span></div>
<div class="timeline"><div class="axis" id="axis"></div><div class="track" id="track"></div></div>
<div class="freeLabel">Свободные промежутки</div><div id="free"></div>
<div class="note">Часовой пояс: ${timezone.replace(/&/g, "&amp;").replace(/</g, "&lt;")}. Данные из раздела «График».</div>
<script>
var data=${safeData};var index=0;
var axis=document.getElementById("axis"),track=document.getElementById("track");
for(var h=0;h<24;h++){var tick=document.createElement("div");tick.className="hour";tick.textContent=(h<10?"0":"")+h+":00";axis.appendChild(tick);}
function draw(){
 var day=data.days[index];document.getElementById("date").textContent=day.label;
 track.innerHTML="";
 day.intervals.forEach(function(item){
  var block=document.createElement("div");block.className="work";
  block.style.top=(item.start/1440*600)+"px";
  block.style.height=Math.max(18,(item.end-item.start)/1440*600)+"px";
  var title=document.createElement("span");title.textContent=item.name;
  var time=document.createElement("small");time.textContent=(item.start===0?"00:00":fmt(item.start))+" — "+fmt(item.end);
  block.appendChild(title);block.appendChild(time);track.appendChild(block);
 });
 var free=day.free.map(function(x){return fmt(x.start)+"–"+fmt(x.end)+" ("+duration(x.end-x.start)+")";});
 document.getElementById("free").textContent=free.length?free.join(" · "):"Свободного времени нет — весь день занят.";
 document.getElementById("prev").disabled=index===0;document.getElementById("next").disabled=index===data.days.length-1;
}
function fmt(m){return m===1440?"24:00":("0"+Math.floor(m/60)).slice(-2)+":"+("0"+m%60).slice(-2);}
function duration(m){var h=Math.floor(m/60),r=m%60;return h?h+" ч"+(r?" "+r+" мин":""):r+" мин";}
document.getElementById("prev").onclick=function(){if(index>0){index--;draw();}};
document.getElementById("next").onclick=function(){if(index<data.days.length-1){index++;draw();}};
draw();
</script></body></html>`;
}

async function sendTimeline(ctx: any, userId: number, chatId: number): Promise<void> {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const today = DateTime.now().setZone(user.timezone).startOf("day");
  const end = today.plus({ days: 14 });
  const shifts = await listShiftsInRange(userId, today.toUTC().toJSDate(), end.toUTC().toJSDate());
  const days = Array.from({ length: 14 }, (_, index) =>
    makeDayData(today.plus({ days: index }), shifts, user.timezone),
  );
  const html = buildWidgetHtml(days, user.timezone);
  if (new TextEncoder().encode(html).length > 32768) {
    throw new Error("HTML-виджет превысил допустимый размер.");
  }
  await ctx.api.callApi("sendWidget", {
    chat_id: chatId,
    html,
    width: 360,
  } as any);
}

shiftTimelineComposer.command("timeline", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  try {
    await sendTimeline(ctx, user.id, ctx.chat!.id);
  } catch (error) {
    console.error("Could not send HTML shift timeline:", error instanceof Error ? error.message : String(error));
    await ctx.reply("Не удалось открыть почасовой график. Проверьте, что Telegram поддерживает HTML-виджеты, и попробуйте ещё раз.");
  }
});

shiftTimelineComposer.callbackQuery("shift:timeline:open", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.callbackQuery.message?.chat.type !== "private") {
    await ctx.reply("Почасовой график доступен только в личном чате с ботом.");
    return;
  }
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  try {
    await sendTimeline(ctx, user.id, ctx.callbackQuery.message.chat.id);
  } catch (error) {
    console.error("Could not send HTML shift timeline:", error instanceof Error ? error.message : String(error));
    await ctx.reply("Не удалось открыть почасовой график. Возможно, текущая версия Telegram ещё не поддерживает HTML-виджеты.");
  }
});
