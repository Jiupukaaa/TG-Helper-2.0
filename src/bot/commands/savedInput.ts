import type { InputRichMessage } from "grammy/types";
import { deleteInputMessageSafely } from "@/bot/inputMessages";
import {
  createSavedGif,
  createSavedLink,
  createSavedPhoto,
  detectSavedLink,
  beginSavedComment,
  setSavedCommentPrompt,
  getSavedCommentSession,
  trackSavedCommentInputMessage,
  listSavedItems,
} from "@/services/savedService";

async function sendSavedReceipt(ctx: any, userId: number, text: string, savedId: number): Promise<void> {
  const card: InputRichMessage = { blocks: [
    { type: "heading", size: 2, text: "🔖 Сохранёнка добавлена" },
    { type: "paragraph", text },
    { type: "buttons", align: "center", buttons: [
      { text: "Открыть запись", callback_data: "saved:rich:view:" + savedId },
      { text: "К сохранёнкам", callback_data: "menu:saved" },
    ] },
  ] };
  const promptMessage = await ctx.api.sendRichMessage(ctx.chat.id, card);
  await setSavedCommentPrompt(userId, ctx.chat.id, promptMessage.message_id);
  await deleteInputMessageSafely(ctx.api, ctx.chat.id, ctx.message.message_id);
}

async function rejectMediaDuringComment(ctx: any, userId: number, pending: any): Promise<void> {
  await trackSavedCommentInputMessage(userId, ctx.message.message_id);
  const card: InputRichMessage = { blocks: [
    { type: "heading", size: 2, text: "⚠️ Ожидается текст" },
    { type: "paragraph", text: "Для комментария отправьте текстовое сообщение. Это сообщение останется до следующего корректного ввода." },
    { type: "buttons", align: "center", buttons: [{ text: "❌ Отмена", callback_data: "saved:rich:comment_cancel" }] },
  ] };
  if (pending.chatId !== null && pending.messageId !== null) await ctx.api.editMessageText(pending.chatId, pending.messageId, card);
  else await ctx.reply("Сейчас ожидаю текстовый комментарий. Отправьте его сообщением или отмените действие в карточке сохранёнки.");
}

export async function handleSavedTextInput(ctx: any, userId: number): Promise<boolean> {
  const text = ctx.message?.text as string | undefined;
  if (!text || text.startsWith("/")) return false;
  const pendingComment = await getSavedCommentSession(userId);
  if (pendingComment) {
    await trackSavedCommentInputMessage(userId, ctx.message.message_id);
    await ctx.reply("Сейчас ожидаю текстовый комментарий. Отправьте его сообщением или отмените действие в карточке сохранёнки.");
    return true;
  }
  const url = detectSavedLink(text);
  if (!url) return false;
  const saved = await createSavedLink(userId, url);
  await beginSavedComment(userId, saved.id, "ADD");
  const card: InputRichMessage = { blocks: [
    { type: "heading", size: 2, text: "🔖 Ссылка сохранена" },
    { type: "paragraph", text: "Хотите добавить комментарий? Напишите его следующим сообщением. Например, зачем вы сохранили эту ссылку или что в ней важно." },
    { type: "paragraph", text: url },
    { type: "buttons", align: "center", buttons: [
      { text: "⏭ Без комментария", callback_data: "saved:input:comment_skip:" + saved.id },
      { text: "Открыть запись", callback_data: "saved:rich:view:" + saved.id },
    ] },
  ] };
  const promptMessage = await ctx.api.sendRichMessage(ctx.chat.id, card);
  await setSavedCommentPrompt(userId, ctx.chat.id, promptMessage.message_id);
  await deleteInputMessageSafely(ctx.api, ctx.chat.id, ctx.message.message_id);
  return true;
}

export async function handleSavedPhotoInput(ctx: any, userId: number): Promise<boolean> {
  const photo = ctx.message?.photo;
  if (!photo?.length) return false;
  if (await getSavedCommentSession(userId)) {
    await trackSavedCommentInputMessage(userId, ctx.message.message_id);
    await ctx.reply("Сейчас ожидаю текстовый комментарий. Отправьте его сообщением или отмените действие в карточке сохранёнки.");
    return true;
  }
  const saved = await createSavedPhoto(userId, photo[photo.length - 1]!.file_id);
  const items = await listSavedItems(userId);
  const number = items.findIndex((item) => item.id === saved.id) + 1;
  await sendSavedReceipt(ctx, userId, "Фото сохранено под номером #" + number + ".", saved.id);
  return true;
}

export async function handleSavedGifInput(ctx: any, userId: number): Promise<boolean> {
  const animation = ctx.message?.animation;
  if (!animation?.file_id) return false;
  if (await getSavedCommentSession(userId)) {
    await trackSavedCommentInputMessage(userId, ctx.message.message_id);
    await ctx.reply("Сейчас ожидаю текстовый комментарий. Отправьте его сообщением или отмените действие в карточке сохранёнки.");
    return true;
  }
  const saved = await createSavedGif(userId, animation.file_id);
  const items = await listSavedItems(userId);
  const number = items.findIndex((item) => item.id === saved.id) + 1;
  await sendSavedReceipt(ctx, userId, "GIF сохранён под номером #" + number + ".", saved.id);
  return true;
}

export async function handleSavedVoiceInput(ctx: any, userId: number): Promise<boolean> {
  if (!await getSavedCommentSession(userId)) return false;
  await trackSavedCommentInputMessage(userId, ctx.message.message_id);
  await ctx.reply("Сейчас ожидаю текстовый комментарий. Отправьте его сообщением или отмените действие в карточке сохранёнки.");
  return true;
}
