import { Composer } from "grammy";
import { getOrCreateUser, updateUserTimezone } from "@/bot/session";
import { listReminders, deleteReminder } from "@/services/remindersService";
import { isValidTimezone } from "@/lib/time";

export const reminderCommandsComposer = new Composer();

reminderCommandsComposer.command("settimezone", async (ctx) => {
  const timezone = ctx.match?.toString().trim();
  if (!timezone) {
    await ctx.reply("Использование: /settimezone <IANA-название зоны>\nНапример: /settimezone Europe/Amsterdam");
    return;
  }
  if (!isValidTimezone(timezone)) {
    await ctx.reply("⚠️ Не удалось распознать часовой пояс. Проверьте название, например: Europe/Amsterdam, Asia/Yerevan.");
    return;
  }
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  await updateUserTimezone(user.id, timezone);
  await ctx.api.sendRichMessage(ctx.chat!.id, { blocks: [
    { type: "heading", size: 2, text: "🌍 Часовой пояс обновлён" },
    { type: "paragraph", text: "Текущий часовой пояс: " + timezone },
    { type: "buttons", align: "center", buttons: [{ text: "🏠 Главное меню", callback_data: "menu:main" }] },
  ] });
});

reminderCommandsComposer.command("cancelreminder", async (ctx) => {
  const argument = ctx.match?.toString().trim();
  const number = Number(argument);
  if (!argument || !Number.isInteger(number) || number < 1) {
    await ctx.reply("Использование: /cancelreminder <номер>");
    return;
  }
  const user = await getOrCreateUser(BigInt(ctx.from!.id));
  const reminders = await listReminders(user.id);
  const reminder = reminders[number - 1];
  if (!reminder) {
    await ctx.reply("Напоминание не найдено. Откройте /reminders, чтобы посмотреть список.");
    return;
  }
  const deleted = await deleteReminder(user.id, reminder.id);
  await ctx.api.sendRichMessage(ctx.chat!.id, { blocks: [
    { type: "heading", size: 2, text: deleted ? "🗑 Напоминание удалено" : "Напоминание не найдено" },
    { type: "buttons", align: "center", buttons: [{ text: "🔔 К напоминаниям", callback_data: "menu:reminders" }] },
  ] });
});
