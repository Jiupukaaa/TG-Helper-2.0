import { Bot } from "grammy";
import { SessionStep } from "@/db/types";
import type { InputRichMessage } from "grammy/types";
import { authMiddleware } from "@/bot/middleware/auth";
import { getOrCreateUser, clearSession, getSession } from "@/bot/session";

import { createNote, createVoiceNote, listNotes } from "@/services/notesService";

import { notesRichComposer } from "./notesRich";

import { reminderCommandsComposer } from "./reminderCommands";
import { remindersRichComposer, handleReminderRichTextInput, handleReminderRichVoiceInput } from "./remindersRich";

import { shiftsRichComposer, handleShiftRichTextInput } from "./shiftsRich";
import { shiftCalendarComposer } from "./shiftCalendar";
import { shiftTimelineComposer } from "./shiftTimeline";
import { freeTimeRichComposer } from "./freeTimeRich";
import { todayRichComposer } from "./todayRich";
import { savedRichComposer, handleSavedRichTextInput } from "./savedRich";
import { handleSavedTextInput, handleSavedPhotoInput, handleSavedGifInput, handleSavedVoiceInput } from "./savedInput";
import { mainMenuRichComposer } from "./mainMenuRich";
import { deleteInputMessageSafely } from "@/bot/inputMessages";

export function registerHandlers(bot: Bot): void {
  bot.use(authMiddleware);
  bot.use(mainMenuRichComposer);
  bot.use(todayRichComposer);
  bot.use(shiftCalendarComposer);
  bot.use(shiftTimelineComposer);
  bot.use(freeTimeRichComposer);
  bot.use(savedRichComposer);
  bot.use(notesRichComposer);
  bot.use(remindersRichComposer);
  bot.use(reminderCommandsComposer);
  bot.use(shiftsRichComposer);
  bot.on("message:text", async (ctx, next) => { const user = await getOrCreateUser(BigInt(ctx.from!.id)); if (await handleSavedRichTextInput(ctx, user.id)) return; if (await handleSavedTextInput(ctx, user.id)) return; if (await handleReminderRichTextInput(ctx, user.id)) return; if (await handleShiftRichTextInput(ctx, user.id)) return; const text = ctx.message.text; if (text.startsWith("/")) return next(); try { const note = await createNote(user.id, text); const notes = await listNotes(user.id); const noteNumber = notes.findIndex((item) => item.id === note.id) + 1; await ctx.api.sendRichMessage(ctx.chat.id, { blocks: [{ type: "heading", size: 2, text: "📝 Заметка сохранена" }, { type: "paragraph", text: "Запись #" + noteNumber + " добавлена." }, { type: "buttons", align: "center", buttons: [{ text: "Открыть заметку", callback_data: "notes:rich:view:" + note.id + ":0" }, { text: "К заметкам", callback_data: "menu:notes" }] }] } as InputRichMessage); await deleteInputMessageSafely(ctx.api, ctx.chat.id, ctx.message.message_id); } catch { await ctx.reply("⚠️ Не удалось сохранить заметку. Попробуйте ещё раз."); } });
  bot.on("message:photo", async (ctx) => { const user = await getOrCreateUser(BigInt(ctx.from!.id)); if (await handleSavedPhotoInput(ctx, user.id)) return; });
  bot.on("message:animation", async (ctx) => { const user = await getOrCreateUser(BigInt(ctx.from!.id)); if (await handleSavedGifInput(ctx, user.id)) return; });
  bot.on("message:voice", async (ctx) => {
    const user = await getOrCreateUser(BigInt(ctx.from!.id));
    if (await handleSavedVoiceInput(ctx, user.id)) return;
    if (await handleReminderRichVoiceInput(ctx, user.id)) return;
    const session = await getSession(user.id);
    if (session && session.step !== SessionStep.IDLE) { await ctx.reply("Сейчас бот ожидает другой тип сообщения. Завершите текущий сценарий или отмените его."); return; }
    const voiceFileId = ctx.message.voice.file_id;
    const note = await createVoiceNote(user.id, voiceFileId);
    const notes = await listNotes(user.id);
    const noteNumber = notes.findIndex((item) => item.id === note.id) + 1;
    await ctx.api.sendRichMessage(ctx.chat.id, { blocks: [
      { type: "heading", size: 2, text: "🎙️ Голосовая заметка сохранена" },
      { type: "paragraph", text: "Запись #" + noteNumber + " добавлена." },
      { type: "buttons", align: "center", buttons: [
        { text: "🔄 Заменить аудио", callback_data: "notes:rich:replace:" + note.id },
        { text: "📝 К заметкам", callback_data: "menu:notes" },
      ] },
    ] } as InputRichMessage);
    await deleteInputMessageSafely(ctx.api, ctx.chat.id, ctx.message.message_id);
  });
  bot.on("message", async (ctx, next) => { if (ctx.message.text?.startsWith("/")) { const user = await getOrCreateUser(BigInt(ctx.from!.id)); await clearSession(user.id); await ctx.reply("Неизвестная команда. Используйте кнопки меню или /today, /notes, /reminders, /shifts, /calendar и /saved.", { reply_markup: { remove_keyboard: true } }); return; } await next(); });
  bot.catch((err) => { console.error("Bot error:", err.message); });
}
