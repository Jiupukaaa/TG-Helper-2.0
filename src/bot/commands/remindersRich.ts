import { Composer } from "grammy";
import type { InputRichBlock, InputRichMessage } from "grammy/types";
import { DateTime } from "luxon";
import { SessionStep, type Reminder } from "@/db/types";
import { getOrCreateUser, getSession, setSessionStep, clearSession, type SessionDraft } from "@/bot/session";
import {
  createReminder, listReminders, getOwnedReminder, getReminderGroup,
  deleteReminder, deleteReminderGroup, updateReminderGroup, ValidationError,
} from "@/services/remindersService";
import { VOICE_NOTE_TEXT } from "@/services/notesService";
import { trackPendingInputMessage, deletePendingInputMessages } from "@/bot/inputMessages";
import { DEFAULT_TIMEZONE, parseLocalDateTime, formatLocalDateTime } from "@/lib/time";

export const remindersRichComposer = new Composer();
const PAGE_SIZE = 8;
const INSTANCE_PAGE_SIZE = 8;
type RepeatRule = "daily" | "weekly" | "monthly";
type RichDraft = {
  text?: string; voiceFileId?: string; dueAt?: string;
  awaitingRepeatCount?: boolean; repeatRule?: RepeatRule;
  editMode?: "date" | "time" | "text"; editReminderId?: number;
  richChatId?: number; richMessageId?: number;
  selectedDate?: string; calendarMonth?: string; awaitingManualTime?: boolean;
};

function available(ctx: any): boolean {
  return (ctx.chat?.type ?? ctx.callbackQuery?.message?.chat?.type) === "private";
}
function buttons(items: Array<{text:string; data:string; style?:"success"|"danger"}>): InputRichBlock {
  return { type:"buttons", align:"center", buttons:items.map(x=>({text:x.text, callback_data:x.data, ...(x.style?{style:x.style}:{})})) };
}
function repeatLabel(rule: string | null): string {
  return ({daily:"ежедневно",weekly:"еженедельно",monthly:"ежемесячно"} as Record<string,string>)[rule ?? ""] ?? "по расписанию";
}
function reminderTitle(r: Reminder): string { return r.voiceFileId ? "🎙️ Голосовое напоминание" : r.text; }
function promptCard(title:string, prompt:string, rows:Array<Array<{text:string;data:string;style?:"success"|"danger"}>>=[]):InputRichMessage {
  return {blocks:[{type:"heading",size:2,text:title},{type:"paragraph",text:prompt},...rows.map(buttons),buttons([{text:"❌ Отмена",data:"reminders:rich:cancel",style:"danger"}])]};
}
function listCard(items:Reminder[],page:number,tz:string):InputRichMessage {
  const groups:Array<{id:number; first:Reminder; count:number}>= [];
  const seen=new Set<string>();
  for(const item of items){
    const key=item.repeatGroupId ?? `single-${item.id}`;
    if(seen.has(key)) continue;
    seen.add(key);
    const group=item.repeatGroupId ? items.filter(x=>x.repeatGroupId===item.repeatGroupId) : [item];
    groups.push({id:item.id,first:group[0]!,count:group.length});
  }
  const pages=Math.max(1,Math.ceil(groups.length/PAGE_SIZE));
  const p=Math.max(0,Math.min(page,pages-1));
  const visible=groups.slice(p*PAGE_SIZE,(p+1)*PAGE_SIZE);
  const blocks:InputRichBlock[]=[
    {type:"heading",size:2,text:"🔔 Ваши напоминания"},
    {type:"paragraph",text:groups.length?`Активных напоминаний: ${groups.length}. Нажмите на напоминание, чтобы раскрыть текст и действия.`:"Напоминаний пока нет. Создайте первое!"},
  ];
  for(let i=0;i<visible.length;i++){
    const g=visible[i]!;
    const first=g.first;
    const number=p*PAGE_SIZE+i+1;
    const preview=first.voiceFileId ? "Голосовое напоминание" : first.text.replace(/\s+/g," ").trim();
    const summary=`${first.repeatGroupId?"🔁":"⏰"} #${number} — ${preview.slice(0,64)}${preview.length>64?"…":""}`;
    const detailBlocks:InputRichBlock[]=[
      {type:"paragraph",text:first.voiceFileId?"🎙️ Голосовое напоминание":first.text},
      {type:"paragraph",text:`${first.repeatGroupId?repeatLabel(first.repeatRule)+" · "+g.count+" срабатываний\n":""}Следующее: ${formatLocalDateTime(first.dueAt,tz)}`},
      buttons([{text:"✏️ Изменить",data:`reminders:rich:edit:${first.id}`},{text:"🗑 Удалить",data:`reminders:rich:delete:${first.id}`,style:"danger"}]),
    ];
    if(first.voiceFileId) detailBlocks.push(buttons([{text:"▶️ Прослушать",data:`reminders:rich:voice:${first.id}`}]));
    if(g.count>1) detailBlocks.push(buttons([{text:"❌ Удалить одно срабатывание",data:`reminders:rich:instances:${first.id}:0`,style:"danger"}]));
    blocks.push({type:"details",summary,blocks:detailBlocks});
  }
  if(pages>1){
    const nav=[] as Array<{text:string;data:string}>;
    if(p>0)nav.push({text:"‹",data:`reminders:rich:list:${p-1}`});
    nav.push({text:`${p+1}/${pages}`,data:"reminders:rich:noop"});
    if(p<pages-1)nav.push({text:"›",data:`reminders:rich:list:${p+1}`});
    blocks.push(buttons(nav));
  }
  blocks.push(buttons([{text:"➕ Новое напоминание",data:"reminders:rich:new",style:"success"}]));
  blocks.push(buttons([{text:"🏠 Главное меню",data:"menu:main"}]));
  return {blocks};
}
function detailCard(group:Reminder[],tz:string):InputRichMessage {
  const first=group[0]!;
  const blocks:InputRichBlock[]=[
    {type:"heading",size:2,text:first.repeatGroupId?"🔁 Повторяющееся напоминание":"⏰ Напоминание"},
    {type:"paragraph",text:reminderTitle(first)},
    {type:"paragraph",text:`${first.repeatGroupId?repeatLabel(first.repeatRule)+"\nОставшихся срабатываний: "+group.length+"\n":""}Следующее: ${formatLocalDateTime(first.dueAt,tz)}`},
    buttons([{text:"✏️ Изменить",data:`reminders:rich:edit:${first.id}`},{text:"🗑 Удалить",data:`reminders:rich:delete:${first.id}`,style:"danger"}]),
  ];
  if(first.voiceFileId) blocks.push(buttons([{text:"▶️ Прослушать",data:`reminders:rich:voice:${first.id}`}]));
  if(group.length>1) blocks.push(buttons([{text:"❌ Удалить одно срабатывание",data:`reminders:rich:instances:${first.id}:0`,style:"danger"}]));
  blocks.push(buttons([{text:"⬅️ К списку",data:"reminders:rich:list:0"}]));
  return {blocks};
}
async function editCard(ctx:any,card:InputRichMessage):Promise<void>{
  const m=ctx.callbackQuery?.message;
  if(!m) throw new Error("Missing Rich reminder message");
  await ctx.api.editMessageText(m.chat.id,m.message_id,card);
}
async function sendList(ctx:any,userId:number,page=0,edit=false):Promise<void>{
  const user=await getOrCreateUser(BigInt(ctx.from!.id));
  const card=listCard(await listReminders(userId),page,user.timezone);
  const m=ctx.callbackQuery?.message;
  if(edit&&m) await ctx.api.editMessageText(m.chat.id,m.message_id,card);
  else await ctx.api.sendRichMessage(ctx.chat?.id??m?.chat.id,card);
}
async function activeSession(ctx:any,userId:number):Promise<{draft:RichDraft;step:string}|null>{
  const m=ctx.callbackQuery?.message;
  const s=await getSession(userId);
  const d=(s?.draft as RichDraft|null)??{};
  if(!s||!m||d.richChatId!==m.chat.id||d.richMessageId!==m.message_id) return null;
  return {draft:d,step:s.step};
}
async function startInput(ctx:any,userId:number,step:typeof SessionStep.REMINDER_AWAITING_TEXT|typeof SessionStep.REMINDER_AWAITING_DATETIME,draft:RichDraft,title:string,prompt:string):Promise<void>{
  const m=ctx.callbackQuery.message;
  const current=await getSession(userId);
  if(current&&current.step!==SessionStep.IDLE){await ctx.reply("Сначала завершите или отмените текущий сценарий, затем вернитесь к напоминаниям.");return;}
  const full={...draft,richChatId:m.chat.id,richMessageId:m.message_id};
  await setSessionStep(userId,step,full as SessionDraft);
  await editCard(ctx,promptCard(title,prompt));
}
async function showDetail(ctx:any,userId:number,id:number):Promise<void>{
  const r=await getOwnedReminder(userId,id);
  if(!r){await ctx.reply("Напоминание не найдено или уже отправлено.");return;}
  const group=await getReminderGroup(userId,id);
  const user=await getOrCreateUser(BigInt(ctx.from.id));
  await editCard(ctx,detailCard(group,user.timezone));
}

function reminderDateCard(tz:string):InputRichMessage {
 const today=DateTime.now().setZone(tz).startOf("day");
 return {blocks:[{type:"heading",size:2,text:"📅 Дата напоминания"},{type:"paragraph",text:"Когда напомнить?"},
 buttons([{text:"Сегодня · "+today.toFormat("dd.MM"),data:"reminders:rich:date:today"},{text:"Завтра · "+today.plus({days:1}).toFormat("dd.MM"),data:"reminders:rich:date:tomorrow"}]),
 buttons([{text:"🗓 Выбрать дату",data:"reminders:rich:date:calendar"}]),buttons([{text:"❌ Отмена",data:"reminders:rich:cancel",style:"danger"}])]};
}
function reminderCalendarCard(month:DateTime):InputRichMessage {
 const today=DateTime.now().setZone(month.zoneName??"UTC").startOf("day");
 const blocks:InputRichBlock[]=[{type:"heading",size:2,text:"🗓 Выбор даты"},{type:"paragraph",text:"Выберите дату. Прошедшие дни недоступны."},
 buttons([{text:"‹",data:"reminders:rich:calendar:month:"+month.minus({months:1}).toFormat("yyyy-MM-01")},{text:month.toFormat("LLLL yyyy"),data:"reminders:rich:noop"},{text:"›",data:"reminders:rich:calendar:month:"+month.plus({months:1}).toFormat("yyyy-MM-01")}])];
 blocks.push(buttons(["Пн","Вт","Ср","Чт","Пт","Сб","Вс"].map(x=>({text:x,data:"reminders:rich:noop"}))));
 let week:Array<{text:string;data:string}>=[];
 for(let i=1;i<month.startOf("month").weekday;i++)week.push({text:"·",data:"reminders:rich:noop"});
 for(let day=1;day<=(month.daysInMonth??0);day++){const date=month.set({day}),iso=date.toFormat("yyyy-MM-dd");week.push({text:date<today?"·":String(day),data:date<today?"reminders:rich:noop":"reminders:rich:date:pick:"+iso});if(date.weekday===7){blocks.push(buttons(week));week=[];}}
 if(week.length){while(week.length<7)week.push({text:"·",data:"reminders:rich:noop"});blocks.push(buttons(week));}
 blocks.push(buttons([{text:"⬅️ Назад",data:"reminders:rich:date:back"}]),buttons([{text:"❌ Отмена",data:"reminders:rich:cancel",style:"danger"}]));
 return {blocks};
}
function reminderTimeCard(dateISO:string,warning?:string):InputRichMessage {
 const labels=["09:00","12:00","15:00","18:00","20:00"],rows:Array<Array<{text:string;data:string}>>=[];
 for(let i=0;i<labels.length;i+=2)rows.push(labels.slice(i,i+2).map(t=>({text:t,data:"reminders:rich:time:"+t.replace(":","")})));
 return {blocks:[{type:"heading",size:2,text:"⏰ Время напоминания"},{type:"paragraph",text:"Дата: "+DateTime.fromISO(dateISO).toFormat("dd.MM.yyyy")+"\n"+(warning?warning+"\n":"")+"Выберите время или укажите своё."},...rows.map(buttons),buttons([{text:"⌨️ Другое время",data:"reminders:rich:time:other"}]),buttons([{text:"⬅️ Изменить дату",data:"reminders:rich:date:back"}]),buttons([{text:"❌ Отмена",data:"reminders:rich:cancel",style:"danger"}])]};
}
async function showReminderTime(ctx:any,userId:number,draft:RichDraft,dateISO:string):Promise<void>{const next={...draft,selectedDate:dateISO,awaitingManualTime:false};await setSessionStep(userId,SessionStep.REMINDER_AWAITING_DATETIME,next as SessionDraft);await editCard(ctx,reminderTimeCard(dateISO));}
async function acceptReminderTime(ctx:any,userId:number,draft:RichDraft,time:string):Promise<void>{
 const user=await getOrCreateUser(BigInt(ctx.from.id));if(!draft.selectedDate)throw new ValidationError("Сначала выберите дату.");
 const parsed=DateTime.fromISO(draft.selectedDate,{zone:user.timezone}).set({hour:Number(time.slice(0,2)),minute:Number(time.slice(2,4)),second:0,millisecond:0});
 if(!parsed.isValid||!/^([01]\d|2[0-3])[0-5]\d$/.test(time))throw new ValidationError("Некорректное время.");
 if(parsed.toMillis()<=DateTime.now().toMillis())throw new ValidationError("Это время уже прошло. Выберите более позднее время.");
 const next={...draft,dueAt:parsed.toUTC().toISO()!,awaitingManualTime:false};await setSessionStep(userId,SessionStep.REMINDER_AWAITING_DATETIME,next as SessionDraft);
 await editCard(ctx,{blocks:[{type:"heading",size:2,text:"🔁 Повторение"},{type:"paragraph",text:"Текст — Принят: "+(draft.text??"Голосовое напоминание")+"\nДата и время — Приняты: "+parsed.toFormat("dd.MM.yyyy HH:mm")+"\nНужно повторять это напоминание?"},buttons([{text:"Не повторять",data:"reminders:rich:repeat:none"}]),buttons([{text:"Ежедневно",data:"reminders:rich:repeat:daily"},{text:"Еженедельно",data:"reminders:rich:repeat:weekly"}]),buttons([{text:"Ежемесячно",data:"reminders:rich:repeat:monthly"}]),buttons([{text:"❌ Отмена",data:"reminders:rich:cancel",style:"danger"}])]});
}

async function finishToList(ctx:any,userId:number,message:string):Promise<void>{
  await clearSession(userId);
  const user=await getOrCreateUser(BigInt(ctx.from.id));
  const m=ctx.callbackQuery?.message;
  if(m) await ctx.api.editMessageText(m.chat.id,m.message_id,{blocks:[{type:"heading",size:2,text:"✅ Готово"},{type:"paragraph",text:message},buttons([{text:"🔔 К напоминаниям",data:"reminders:rich:list:0"}]) ]});
}

remindersRichComposer.command("reminders",async(ctx,next)=>{
  if(!available(ctx)) return next();
  const user=await getOrCreateUser(BigInt(ctx.from!.id));
  await ctx.api.sendRichMessage(ctx.chat.id,listCard(await listReminders(user.id),0,user.timezone));
});
remindersRichComposer.hears("🔔 Напоминания",async(ctx,next)=>{
  if(!available(ctx)) return next();
  const user=await getOrCreateUser(BigInt(ctx.from!.id));
  await ctx.api.sendRichMessage(ctx.chat.id,listCard(await listReminders(user.id),0,user.timezone));
});
remindersRichComposer.callbackQuery("menu:reminders",async(ctx,next)=>{
  if(!available(ctx)) return next();
  await ctx.answerCallbackQuery();
  const user=await getOrCreateUser(BigInt(ctx.from.id));
  await ctx.api.editMessageText(ctx.callbackQuery.message!.chat.id,ctx.callbackQuery.message!.message_id,listCard(await listReminders(user.id),0,user.timezone));
});
remindersRichComposer.callbackQuery("reminders:rich:noop",async ctx=>{await ctx.answerCallbackQuery();});
remindersRichComposer.callbackQuery(/^reminders:rich:list:(\d+)$/,async ctx=>{
  if(!available(ctx)){await ctx.answerCallbackQuery({text:"Rich-напоминания доступны в личном чате."});return;}
  await ctx.answerCallbackQuery();
  const user=await getOrCreateUser(BigInt(ctx.from.id));
  await sendList(ctx,user.id,Number(ctx.match[1]),true);
});
remindersRichComposer.callbackQuery(/^reminders:rich:view:(\d+)$/,async ctx=>{
  await ctx.answerCallbackQuery();
  const user=await getOrCreateUser(BigInt(ctx.from.id));
  await showDetail(ctx,user.id,Number(ctx.match[1]));
});
remindersRichComposer.callbackQuery("reminders:rich:new",async ctx=>{
  await ctx.answerCallbackQuery();
  const user=await getOrCreateUser(BigInt(ctx.from.id));
  if(user.timezone===DEFAULT_TIMEZONE){await ctx.reply("Сначала укажите часовой пояс командой /settimezone Europe/Amsterdam.");return;}
  await startInput(ctx,user.id,SessionStep.REMINDER_AWAITING_TEXT,{},"➕ Новое напоминание","Отправьте текст напоминания или голосовое сообщение.");
});

remindersRichComposer.callbackQuery("reminders:rich:date:today",async ctx=>{const u=await getOrCreateUser(BigInt(ctx.from.id)),a=await activeSession(ctx,u.id);if(!a||a.step!==SessionStep.REMINDER_AWAITING_DATETIME||!a.draft.text){await ctx.answerCallbackQuery({text:"Сценарий уже завершён.",show_alert:true});return;}await ctx.answerCallbackQuery();await showReminderTime(ctx,u.id,a.draft,DateTime.now().setZone(u.timezone).toFormat("yyyy-MM-dd"));});
remindersRichComposer.callbackQuery("reminders:rich:date:tomorrow",async ctx=>{const u=await getOrCreateUser(BigInt(ctx.from.id)),a=await activeSession(ctx,u.id);if(!a||a.step!==SessionStep.REMINDER_AWAITING_DATETIME||!a.draft.text){await ctx.answerCallbackQuery({text:"Сценарий уже завершён.",show_alert:true});return;}await ctx.answerCallbackQuery();await showReminderTime(ctx,u.id,a.draft,DateTime.now().setZone(u.timezone).plus({days:1}).toFormat("yyyy-MM-dd"));});
remindersRichComposer.callbackQuery("reminders:rich:date:calendar",async ctx=>{const u=await getOrCreateUser(BigInt(ctx.from.id)),a=await activeSession(ctx,u.id);if(!a){await ctx.answerCallbackQuery({text:"Сценарий уже завершён.",show_alert:true});return;}await ctx.answerCallbackQuery();await editCard(ctx,reminderCalendarCard(DateTime.now().setZone(u.timezone).startOf("month")));});
remindersRichComposer.callbackQuery("reminders:rich:date:back",async ctx=>{const u=await getOrCreateUser(BigInt(ctx.from.id)),a=await activeSession(ctx,u.id);if(!a){await ctx.answerCallbackQuery({text:"Сценарий уже завершён.",show_alert:true});return;}await ctx.answerCallbackQuery();await editCard(ctx,reminderDateCard(u.timezone));});
remindersRichComposer.callbackQuery(/^reminders:rich:calendar:month:(\d{4}-\d{2}-\d{2})$/,async ctx=>{const u=await getOrCreateUser(BigInt(ctx.from.id)),a=await activeSession(ctx,u.id);if(!a){await ctx.answerCallbackQuery({text:"Календарь уже неактуален.",show_alert:true});return;}const m=DateTime.fromISO(ctx.match[1]!,{zone:u.timezone}).startOf("month");if(!m.isValid){await ctx.answerCallbackQuery({text:"Некорректный месяц.",show_alert:true});return;}await ctx.answerCallbackQuery();await editCard(ctx,reminderCalendarCard(m));});
remindersRichComposer.callbackQuery(/^reminders:rich:date:pick:(\d{4}-\d{2}-\d{2})$/,async ctx=>{const u=await getOrCreateUser(BigInt(ctx.from.id)),a=await activeSession(ctx,u.id),d=DateTime.fromISO(ctx.match[1]!,{zone:u.timezone}).startOf("day");if(!a||!d.isValid||d<DateTime.now().setZone(u.timezone).startOf("day")){await ctx.answerCallbackQuery({text:"Нельзя выбрать прошедшую дату.",show_alert:true});return;}await ctx.answerCallbackQuery();await showReminderTime(ctx,u.id,a.draft,d.toFormat("yyyy-MM-dd"));});
remindersRichComposer.callbackQuery("reminders:rich:time:other",async ctx=>{const u=await getOrCreateUser(BigInt(ctx.from.id)),a=await activeSession(ctx,u.id);if(!a?.draft.selectedDate){await ctx.answerCallbackQuery({text:"Сначала выберите дату.",show_alert:true});return;}await ctx.answerCallbackQuery();const d={...a.draft,awaitingManualTime:true};await setSessionStep(u.id,SessionStep.REMINDER_AWAITING_DATETIME,d as SessionDraft);await editCard(ctx,promptCard("⏰ Другое время","Введите время в формате HH:mm, например 09:30."));});
remindersRichComposer.callbackQuery(/^reminders:rich:time:(\d{4})$/,async ctx=>{const u=await getOrCreateUser(BigInt(ctx.from.id)),a=await activeSession(ctx,u.id);if(!a?.draft.selectedDate){await ctx.answerCallbackQuery({text:"Сначала выберите дату.",show_alert:true});return;}await ctx.answerCallbackQuery();try{await acceptReminderTime(ctx,u.id,a.draft,ctx.match[1]!);}catch(e){if(e instanceof ValidationError)await editCard(ctx,reminderTimeCard(a.draft.selectedDate!,e.message));else throw e;}});
remindersRichComposer.callbackQuery(/^reminders:rich:repeat:(none|daily|weekly|monthly)$/,async ctx=>{
  const user=await getOrCreateUser(BigInt(ctx.from.id));
  const active=await activeSession(ctx,user.id);
  if(!active||active.step!==SessionStep.REMINDER_AWAITING_DATETIME||!active.draft.dueAt||!active.draft.text){
    await ctx.answerCallbackQuery({text:"Сценарий создания завершён. Начните заново.",show_alert:true});return;
  }
  await ctx.answerCallbackQuery();
  const d=active.draft;
  const reminderText=d.text!;
  const reminderDueAt=d.dueAt!;
  try{
    if(ctx.match[1]==="none"){
      const created=await createReminder(user.id,reminderText,new Date(reminderDueAt),d.voiceFileId);
      await finishToList(ctx,user.id,`Напоминание создано на ${formatLocalDateTime(created.dueAt,user.timezone)}.`);
      return;
    }
    await setSessionStep(user.id,SessionStep.REMINDER_AWAITING_DATETIME,{...d,awaitingRepeatCount:true,repeatRule:ctx.match[1] as RepeatRule} as SessionDraft);
    const labels:Record<RepeatRule,string>={daily:"каждый день",weekly:"каждую неделю",monthly:"каждый месяц"};
    await editCard(ctx,promptCard("🔁 Повторение",`Повторять ${labels[ctx.match[1] as RepeatRule]}.\nВведите количество срабатываний — от 2 до 52.`));
  }catch(e){if(e instanceof ValidationError)await ctx.reply("⚠️ "+e.message);else throw e;}
});
remindersRichComposer.callbackQuery(/^reminders:rich:edit:(\d+)$/,async ctx=>{
  const user=await getOrCreateUser(BigInt(ctx.from.id));const id=Number(ctx.match[1]);
  if(!await getOwnedReminder(user.id,id)){await ctx.answerCallbackQuery({text:"Напоминание не найдено.",show_alert:true});return;}
  await ctx.answerCallbackQuery();
  const current=await getSession(user.id);
  if(current&&current.step!==SessionStep.IDLE){await ctx.reply("Сначала завершите или отмените текущий сценарий.");return;}
  await editCard(ctx,{blocks:[
    {type:"heading",size:2,text:"✏️ Изменение напоминания"},
    {type:"paragraph",text:"Что именно изменить?"},
    buttons([{text:"📝 Текст",data:`reminders:rich:edit_field:text:${id}`}]),
    buttons([{text:"📅 Дату",data:`reminders:rich:edit_field:date:${id}`},{text:"⏰ Время",data:`reminders:rich:edit_field:time:${id}`}]),
    buttons([{text:"⬅️ Назад",data:`reminders:rich:view:${id}`}])
  ]});
});
remindersRichComposer.callbackQuery(/^reminders:rich:edit_field:(date|time|text):(\d+)$/,async ctx=>{
  await ctx.answerCallbackQuery();const user=await getOrCreateUser(BigInt(ctx.from.id));
  const mode=ctx.match[1] as "date"|"time"|"text",id=Number(ctx.match[2]);
  if(!await getOwnedReminder(user.id,id)){await ctx.reply("Напоминание не найдено.");return;}
  const current=await getSession(user.id);
  if(current&&current.step!==SessionStep.IDLE){await ctx.reply("Сначала завершите или отмените текущий сценарий.");return;}
  const m=ctx.callbackQuery.message;
  await setSessionStep(user.id,SessionStep.REMINDER_AWAITING_DATETIME,{editMode:mode,editReminderId:id,richChatId:m!.chat.id,richMessageId:m!.message_id} as SessionDraft);
  const prompts={date:"Введите новую дату первой точки серии в формате DD.MM.YYYY.",time:"Введите новое время в формате HH:mm.",text:"Введите новый текст напоминания."};
  await editCard(ctx,promptCard("✏️ Изменение напоминания",prompts[mode]));
});
remindersRichComposer.callbackQuery(/^reminders:rich:delete:(\d+)$/,async ctx=>{
  await ctx.answerCallbackQuery();
  const user=await getOrCreateUser(BigInt(ctx.from.id));const id=Number(ctx.match[1]);
  const group=await getReminderGroup(user.id,id);
  if(!group.length){await ctx.reply("Напоминание уже недоступно.");return;}
  const m=ctx.callbackQuery.message;
  await ctx.api.editMessageText(m!.chat.id,m!.message_id,{blocks:[
    {type:"heading",size:2,text:"🗑 Удаление напоминания"},
    {type:"paragraph",text:`Удалить ${group.length>1?"всю серию из "+group.length+" срабатываний":"это напоминание"}? Действие необратимо.`},
    buttons([{text:"✅ Да, удалить",data:`reminders:rich:delete_confirm:${id}`,style:"danger"},{text:"❌ Отмена",data:`reminders:rich:view:${id}`}])
  ]});
});
remindersRichComposer.callbackQuery(/^reminders:rich:delete_confirm:(\d+)$/,async ctx=>{
  await ctx.answerCallbackQuery();const user=await getOrCreateUser(BigInt(ctx.from.id));
  const count=await deleteReminderGroup(user.id,Number(ctx.match[1]));
  await finishToList(ctx,user.id,count?`Удалено напоминаний: ${count}.`:"Напоминание не найдено.");
});
remindersRichComposer.callbackQuery(/^reminders:rich:instances:(\d+):(\d+)$/,async ctx=>{
  await ctx.answerCallbackQuery();const user=await getOrCreateUser(BigInt(ctx.from.id));
  const group=await getReminderGroup(user.id,Number(ctx.match[1]));
  if(!group.length){await ctx.reply("Серия больше не найдена.");return;}
  const pages=Math.ceil(group.length/INSTANCE_PAGE_SIZE),page=Math.max(0,Math.min(Number(ctx.match[2]),pages-1));
  const slice=group.slice(page*INSTANCE_PAGE_SIZE,(page+1)*INSTANCE_PAGE_SIZE);
  const blocks:InputRichBlock[]=[{type:"heading",size:2,text:"❌ Удаление одного срабатывания"},{type:"paragraph",text:"Выберите конкретную дату:"}];
  for(let i=0;i<slice.length;i+=2)blocks.push(buttons(slice.slice(i,i+2).map((r,j)=>({text:`#${page*INSTANCE_PAGE_SIZE+i+j+1} · ${formatLocalDateTime(r.dueAt,user.timezone)}`,data:`reminders:rich:instance_confirm:${r.id}`}))));
  if(pages>1){const nav=[] as Array<{text:string;data:string}>;if(page>0)nav.push({text:"‹",data:`reminders:rich:instances:${group[0]!.id}:${page-1}`});nav.push({text:`${page+1}/${pages}`,data:"reminders:rich:noop"});if(page<pages-1)nav.push({text:"›",data:`reminders:rich:instances:${group[0]!.id}:${page+1}`});blocks.push(buttons(nav));}
  blocks.push(buttons([{text:"⬅️ Назад",data:`reminders:rich:view:${group[0]!.id}`}]));
  await editCard(ctx,{blocks});
});
remindersRichComposer.callbackQuery(/^reminders:rich:instance_confirm:(\d+)$/,async ctx=>{
  await ctx.answerCallbackQuery();const user=await getOrCreateUser(BigInt(ctx.from.id));const id=Number(ctx.match[1]);
  const r=await getOwnedReminder(user.id,id);
  if(!r){await ctx.reply("Это срабатывание уже недоступно.");return;}
  await editCard(ctx,{blocks:[
    {type:"heading",size:2,text:"🗑 Удалить одно срабатывание?"},
    {type:"paragraph",text:`${formatLocalDateTime(r.dueAt,user.timezone)}\n${reminderTitle(r)}`},
    buttons([{text:"✅ Удалить",data:`reminders:rich:instance_delete:${id}`,style:"danger"},{text:"❌ Отмена",data:`reminders:rich:view:${id}`}])
  ]});
});
remindersRichComposer.callbackQuery(/^reminders:rich:instance_delete:(\d+)$/,async ctx=>{
  await ctx.answerCallbackQuery();const user=await getOrCreateUser(BigInt(ctx.from.id));
  const removed=await deleteReminder(user.id,Number(ctx.match[1]));
  await finishToList(ctx,user.id,removed?"Одно срабатывание удалено.":"Срабатывание уже недоступно.");
});
remindersRichComposer.callbackQuery(/^reminders:rich:voice:(\d+)$/,async ctx=>{
  const user=await getOrCreateUser(BigInt(ctx.from.id));const r=await getOwnedReminder(user.id,Number(ctx.match[1]));
  await ctx.answerCallbackQuery();
  if(!r?.voiceFileId){await ctx.reply("Голосовое напоминание недоступно.");return;}
  await ctx.api.sendVoice(ctx.callbackQuery.message!.chat.id,r.voiceFileId);
});
remindersRichComposer.callbackQuery("reminders:rich:cancel",async ctx=>{
  const user=await getOrCreateUser(BigInt(ctx.from.id));
  const active=await getSession(user.id); const activeDraft=(active?.draft as RichDraft|null)??{};
  const message=ctx.callbackQuery.message;
  if(!active || !message || activeDraft.richChatId!==message.chat.id || activeDraft.richMessageId!==message.message_id || (active.step!==SessionStep.REMINDER_AWAITING_TEXT && active.step!==SessionStep.REMINDER_AWAITING_DATETIME)){
    await ctx.answerCallbackQuery({text:"Этот сценарий уже неактуален.",show_alert:true});return;
  }
  await ctx.answerCallbackQuery();
  await deletePendingInputMessages(ctx.api,user.id,message.chat.id);
  await clearSession(user.id);
  const u=await getOrCreateUser(BigInt(ctx.from.id));
  await editCard(ctx,listCard(await listReminders(user.id),0,u.timezone));
});

export async function handleReminderRichTextInput(ctx:any,userId:number):Promise<boolean>{
  const session=await getSession(userId);if(!session)return false;
  const d=(session.draft as RichDraft|null)??{};
  if(d.richChatId!==undefined&&d.richChatId!==ctx.chat?.id)return true;
  if(!d.richChatId||!d.richMessageId)return false;
  const text=(ctx.message?.text as string|undefined)?.trim();if(!text||text.startsWith("/"))return false;
  const updatePrompt=async(card:InputRichMessage)=>ctx.api.editMessageText(d.richChatId!,d.richMessageId!,card);
  if(session.step===SessionStep.REMINDER_AWAITING_TEXT){
    try{
      if(!text)throw new ValidationError("Текст не может быть пустым.");
      if(text.length>1000)throw new ValidationError("Максимум 1000 символов.");
      await setSessionStep(userId,SessionStep.REMINDER_AWAITING_DATETIME,{...d,text} as SessionDraft);
      await updatePrompt(reminderDateCard((await getOrCreateUser(BigInt(ctx.from.id))).timezone));
      await deletePendingInputMessages(ctx.api,userId,ctx.chat.id,ctx.message.message_id);
    }catch(e){if(e instanceof ValidationError){await trackPendingInputMessage(userId,ctx.chat.id,ctx.message.message_id);await updatePrompt(promptCard("⚠️ Ошибка ввода",e.message+"\nПопробуйте ещё раз."));}else throw e;}
    return true;
  }
  if(session.step!==SessionStep.REMINDER_AWAITING_DATETIME)return false;
  try{
    if(d.editMode){
      if(!d.editReminderId)throw new ValidationError("Не удалось определить напоминание.");
      if(d.editMode==="text")await updateReminderGroup(userId,d.editReminderId,{text});
      else{
        const group=await getReminderGroup(userId,d.editReminderId);if(!group.length)throw new ValidationError("Напоминание не найдено.");
        const timezone=(await getOrCreateUser(BigInt(ctx.from.id))).timezone;
        const current=DateTime.fromJSDate(group[0]!.dueAt,{zone:timezone});
        const parsed=DateTime.fromFormat(text,d.editMode==="date"?"dd.MM.yyyy":"HH:mm",{zone:timezone});
        if(!parsed.isValid)throw new ValidationError(d.editMode==="date"?"Неверная дата. Используйте DD.MM.YYYY.":"Неверное время. Используйте HH:mm.");
        const next=d.editMode==="date"?parsed.set({hour:current.hour,minute:current.minute,second:current.second,millisecond:0}):current.set({hour:parsed.hour,minute:parsed.minute,second:0,millisecond:0});
        await updateReminderGroup(userId,d.editReminderId,{dueAt:next.toJSDate()});
      }
      await deletePendingInputMessages(ctx.api,userId,ctx.chat.id,ctx.message.message_id);
      await clearSession(userId);
      const u=await getOrCreateUser(BigInt(ctx.from.id));
      await ctx.api.editMessageText(d.richChatId,d.richMessageId,listCard(await listReminders(userId),0,u.timezone));
      return true;
    }
    if(d.awaitingRepeatCount){
      const count=Number(text);
      if(!Number.isInteger(count)||count<2||count>52||!d.dueAt||!d.text||!d.repeatRule)throw new ValidationError("Введите целое число от 2 до 52.");
      const u=await getOrCreateUser(BigInt(ctx.from.id));const first=DateTime.fromJSDate(new Date(d.dueAt),{zone:u.timezone});
      const ids=Array.from({length:count},(_,i)=>d.repeatRule==="daily"?first.plus({days:i}):d.repeatRule==="weekly"?first.plus({weeks:i}):first.plus({months:i}));
      const groupId=crypto.randomUUID();
      for(const dt of ids)await createReminder(userId,d.text,dt.toJSDate(),d.voiceFileId,{repeatGroupId:groupId,repeatRule:d.repeatRule});
      await deletePendingInputMessages(ctx.api,userId,ctx.chat.id,ctx.message.message_id);
      await clearSession(userId);
      await ctx.api.editMessageText(d.richChatId,d.richMessageId,listCard(await listReminders(userId),0,u.timezone));
      return true;
    }
    if(!d.selectedDate)throw new ValidationError("Сначала выберите дату.");
    if(!d.awaitingManualTime)throw new ValidationError("Выберите время с помощью кнопок.");
    if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(text))throw new ValidationError("Неверный формат. Используйте HH:mm, например 09:30.");
    await acceptReminderTime(ctx,userId,d,text.replace(":",""));
    await deletePendingInputMessages(ctx.api,userId,ctx.chat.id,ctx.message.message_id);
  }catch(e){if(e instanceof ValidationError){await trackPendingInputMessage(userId,ctx.chat.id,ctx.message.message_id);await updatePrompt(promptCard("⚠️ Ошибка ввода",e.message+"\nИсправьте значение и отправьте его ещё раз."));}else throw e;}
  return true;
}
export async function handleReminderRichVoiceInput(ctx:any,userId:number):Promise<boolean>{
  const session=await getSession(userId);if(!session||session.step!==SessionStep.REMINDER_AWAITING_TEXT)return false;
  const d=(session.draft as RichDraft|null)??{};
  if(d.richChatId!==undefined&&d.richChatId!==ctx.chat?.id)return true;
  if(!d.richChatId||!d.richMessageId)return false;
  const fileId=ctx.message?.voice?.file_id as string|undefined;if(!fileId)return false;
  const next={...d,text:VOICE_NOTE_TEXT,voiceFileId:fileId};
  await setSessionStep(userId,SessionStep.REMINDER_AWAITING_DATETIME,next as SessionDraft);
  const user=await getOrCreateUser(BigInt(ctx.from.id));
  await ctx.api.editMessageText(d.richChatId,d.richMessageId,reminderDateCard(user.timezone));
  await deletePendingInputMessages(ctx.api,userId,ctx.chat.id,ctx.message.message_id);
  return true;
}
