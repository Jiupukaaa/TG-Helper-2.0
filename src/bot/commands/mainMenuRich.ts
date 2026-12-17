import { Composer } from "grammy";
import type { InputRichBlock, InputRichMessage } from "grammy/types";
import { getOrCreateUser } from "@/bot/session";
import { DEFAULT_TIMEZONE } from "@/lib/time";

export const mainMenuRichComposer = new Composer();

function menuCard(timezone: string, welcome = false): InputRichMessage {
  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: welcome ? "👋 Добро пожаловать в TG Helper" : "🤖 TG Helper" },
    { type: "paragraph", text: "Главное меню" },
    { type: "paragraph", text: timezone === DEFAULT_TIMEZONE
      ? "⚠️ Сначала укажите часовой пояс командой /settimezone Europe/Amsterdam."
      : "🌍 Часовой пояс: " + timezone },
    { type: "buttons", align: "center", buttons: [
      { text: "☀️ Сегодня", callback_data: "menu:today" },
      { text: "📅 График", callback_data: "menu:shifts" },
    ] },
    { type: "buttons", align: "center", buttons: [
      { text: "🗓 Календарь", callback_data: "shift:calendar" },
      { text: "🕒 Почасовой график", callback_data: "shift:timeline:open" },
    ] },
    { type: "buttons", align: "center", buttons: [
      { text: "📝 Заметки", callback_data: "menu:notes" },
    ] },
    { type: "buttons", align: "center", buttons: [
      { text: "🔔 Напоминания", callback_data: "menu:reminders" },
      { text: "🔖 Сохранёнки", callback_data: "menu:saved" },
    ] },
  ];
  return { blocks };
}

async function sendMenu(ctx: any, welcome = false): Promise<void> {
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  // Remove the persistent legacy reply keyboard from existing chats.
  await ctx.reply("Меню обновлено.", { reply_markup: { remove_keyboard: true } });
  await ctx.api.sendRichMessage(ctx.chat!.id, menuCard(user.timezone, welcome));
}

mainMenuRichComposer.command("start", async (ctx) => { await sendMenu(ctx, true); });
mainMenuRichComposer.command("menu", async (ctx) => { await sendMenu(ctx); });
mainMenuRichComposer.callbackQuery("menu:main", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const message = ctx.callbackQuery.message;
  if (!message) return;
  await ctx.api.editMessageText(message.chat.id, message.message_id, menuCard(user.timezone));
});
