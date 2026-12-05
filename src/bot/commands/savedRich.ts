import { Composer } from "grammy";
import type { InputRichBlock, InputRichMessage } from "grammy/types";
import { getOrCreateUser, getSession, setSessionStep, clearSession } from "@/bot/session";
import { SessionStep } from "@/db/types";
import {
  beginSavedComment,
  cancelSavedComment,
  countUnsortedSavedItems,
  deleteSavedItem,
  getNextUnsortedSavedItem,
  getOwnedSavedItem,
  getSavedCommentSession,
  listSavedItems,
  savePendingSavedComment,
  setSavedCommentPrompt,
  trackSavedCommentInputMessage,
} from "@/services/savedService";
import { deleteInputMessagesSafely } from "@/bot/inputMessages";
import {
  advanceSavedSortSession,
  createSavedSortSession,
  finishSavedSortSession,
  getSavedSortSession,
  transitionSavedSortSession,
  type SavedSortSession,
} from "@/services/savedSortService";
import type { SavedItem } from "@/db/types";

export const savedRichComposer = new Composer();

type SavedFilter = "ALL" | "LINK" | "PHOTO" | "GIF";
const SAVED_PAGE_SIZE = 6;

function savedButtons(items: Array<{ text: string; data: string; style?: "success" | "danger" }>): InputRichBlock {
  return { type: "buttons", align: "center", buttons: items.map((item) => ({
    text: item.text, callback_data: item.data, ...(item.style ? { style: item.style } : {}),
  })) };
}

function savedMenuCard(total: number, pending: number): InputRichMessage {
  return { blocks: [
    { type: "heading", size: 2, text: "🔖 Сохранёнки" },
    { type: "paragraph", text: "Всего записей: " + total + "\nОжидают сортировки: " + pending },
    savedButtons([{ text: "📚 Все сохранёнки", data: "saved:rich:list:ALL:0" }]),
    savedButtons([{ text: "🔄 Начать сортировку", data: "saved:sort:rich:start", style: "success" }]),
    savedButtons([{ text: "➕ Как добавить", data: "saved:rich:add_help" }]),
    savedButtons([{ text: "🏠 Главное меню", data: "menu:main" }]),
  ] };
}

function savedListCard(all: SavedItem[], filter: SavedFilter, page: number): InputRichMessage {
  const filtered = filter === "ALL" ? all : all.filter((item) => item.type === filter);
  const pages = Math.max(1, Math.ceil(filtered.length / SAVED_PAGE_SIZE));
  const current = Math.max(0, Math.min(page, pages - 1));
  const visible = filtered.slice(current * SAVED_PAGE_SIZE, (current + 1) * SAVED_PAGE_SIZE);
  const counts = "Всего: " + all.length + " · 🔗 " + all.filter((x) => x.type === "LINK").length +
    " · 🖼️ " + all.filter((x) => x.type === "PHOTO").length + " · 🎞️ " + all.filter((x) => x.type === "GIF").length;
  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: "📚 Сохранёнки" },
    { type: "paragraph", text: counts + "\nФильтр: " + (filter === "ALL" ? "Все" : filter === "LINK" ? "Ссылки" : filter === "PHOTO" ? "Фото" : "GIF") },
    savedButtons([
      { text: filter === "ALL" ? "✓ Все" : "Все", data: "saved:rich:list:ALL:0" },
      { text: filter === "LINK" ? "✓ Ссылки" : "🔗 Ссылки", data: "saved:rich:list:LINK:0" },
    ]),
    savedButtons([
      { text: filter === "PHOTO" ? "✓ Фото" : "🖼️ Фото", data: "saved:rich:list:PHOTO:0" },
      { text: filter === "GIF" ? "✓ GIF" : "🎞️ GIF", data: "saved:rich:list:GIF:0" },
    ]),
  ];
  if (!visible.length) blocks.push({ type: "paragraph", text: "В этой категории пока ничего нет." });
  for (const item of visible) {
    const number = all.findIndex((entry) => entry.id === item.id) + 1;
    const label = item.type === "LINK" ? "🔗 Ссылка" : item.type === "PHOTO" ? "🖼️ Фото" : "🎞️ GIF";
    blocks.push({ type: "paragraph", text: "#" + number + " " + label + (item.comment ? "\n💬 " + item.comment : "") });
    blocks.push(savedButtons([{ text: "Открыть #" + number, data: "saved:rich:view:" + item.id }]));
  }
  if (pages > 1) blocks.push(savedButtons([
    ...(current > 0 ? [{ text: "◀️", data: "saved:rich:list:" + filter + ":" + (current - 1) }] : []),
    { text: (current + 1) + "/" + pages, data: "saved:rich:noop" },
    ...(current < pages - 1 ? [{ text: "▶️", data: "saved:rich:list:" + filter + ":" + (current + 1) }] : []),
  ]));
  blocks.push(savedButtons([{ text: "🔄 Сортировка", data: "saved:sort:rich:start" }, { text: "🗑 Удалить несколько", data: "saved:rich:bulk" }]));
  blocks.push(savedButtons([{ text: "⬅️ К сохранёнкам", data: "menu:saved" }, { text: "🏠 Главное меню", data: "menu:main" }]));
  return { blocks };
}

function savedDetailCard(item: SavedItem, number: number): InputRichMessage {
  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: "🔖 Сохранёнка #" + number },
    { type: "paragraph", text: item.type === "LINK" ? "Тип: ссылка" : item.type === "PHOTO" ? "Тип: фото" : "Тип: GIF" },
  ];
  if (item.type === "LINK") blocks.push({ type: "paragraph", text: item.url ? [{ type: "url", text: item.url, url: item.url }] : "Ссылка отсутствует." });
  else if (item.type === "PHOTO" && item.fileId) blocks.push({ type: "photo", photo: { type: "photo", media: item.fileId } });
  else if (item.type === "GIF" && item.fileId) blocks.push({ type: "animation", animation: { type: "animation", media: item.fileId } });
  else blocks.push({ type: "paragraph", text: "Файл недоступен." });
  blocks.push({ type: "paragraph", text: item.comment ? "💬 Комментарий: " + item.comment : "💬 Комментария пока нет." });
  const actions = [{ text: "💬 " + (item.comment ? "Изменить комментарий" : "Добавить комментарий"), data: "saved:rich:comment:" + item.id }];
  if (item.fileId) actions.push({ text: item.type === "PHOTO" ? "📤 Отправить фото" : "📤 Отправить GIF", data: "saved:rich:send:" + item.id });
  blocks.push(savedButtons(actions));
  blocks.push(savedButtons([{ text: "🗑 Удалить", data: "saved:rich:delete:" + item.id, style: "danger" }]));
  blocks.push(savedButtons([{ text: "⬅️ К списку", data: "saved:rich:list:ALL:0" }, { text: "🔖 К сохранёнкам", data: "menu:saved" }]));
  return { blocks };
}

async function editSavedCard(ctx: any, card: InputRichMessage): Promise<void> {
  const message = ctx.callbackQuery?.message;
  if (message) await ctx.api.editMessageText(message.chat.id, message.message_id, card);
  else await ctx.api.sendRichMessage(ctx.chat.id, card);
}

async function showSavedMenu(ctx: any, edit: boolean): Promise<void> {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const [items, pending] = await Promise.all([listSavedItems(user.id), countUnsortedSavedItems(user.id)]);
  const card = savedMenuCard(items.length, pending);
  if (edit && ctx.callbackQuery?.message) await editSavedCard(ctx, card);
  else await ctx.api.sendRichMessage(ctx.chat.id, card);
}

savedRichComposer.command("saved", async (ctx) => { await showSavedMenu(ctx, false); });
savedRichComposer.hears("🔖 Сохранёнки", async (ctx) => { await showSavedMenu(ctx, false); });
savedRichComposer.callbackQuery("menu:saved", async (ctx) => { await ctx.answerCallbackQuery(); await showSavedMenu(ctx, true); });
savedRichComposer.callbackQuery("saved:rich:noop", async (ctx) => { await ctx.answerCallbackQuery(); });
savedRichComposer.callbackQuery("saved:rich:add_help", async (ctx) => {
  await ctx.answerCallbackQuery();
  await editSavedCard(ctx, { blocks: [
    { type: "heading", size: 2, text: "➕ Добавление сохранёнок" },
    { type: "paragraph", text: "Просто отправьте боту ссылку YouTube, TikTok или Twitch, фотографию либо GIF. Бот сохранит материал автоматически." },
    savedButtons([{ text: "⬅️ К сохранёнкам", data: "menu:saved" }]),
  ] });
});
savedRichComposer.callbackQuery(/^saved:rich:list:(ALL|LINK|PHOTO|GIF):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const items = await listSavedItems(user.id);
  await editSavedCard(ctx, savedListCard(items, ctx.match[1] as SavedFilter, Number(ctx.match[2])));
});
savedRichComposer.callbackQuery(/^saved:rich:view:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const id = Number(ctx.match[1]);
  const item = await getOwnedSavedItem(user.id, id);
  if (!item) { await ctx.reply("Сохранёнка не найдена или уже удалена."); return; }
  const all = await listSavedItems(user.id);
  await editSavedCard(ctx, savedDetailCard(item, all.findIndex((x) => x.id === id) + 1));
});
savedRichComposer.callbackQuery(/^saved:rich:send:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const item = await getOwnedSavedItem(user.id, Number(ctx.match[1]));
  if (!item?.fileId) { await ctx.reply("Файл сохранёнки не найден."); return; }
  const chatId = ctx.chat?.id ?? ctx.callbackQuery.message?.chat.id;
  if (!chatId) return;
  if (item.type === "PHOTO") await ctx.api.sendPhoto(chatId, item.fileId);
  else if (item.type === "GIF") await ctx.api.sendAnimation(chatId, item.fileId);
});
savedRichComposer.callbackQuery(/^saved:rich:delete:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const id = Number(ctx.match[1]);
  await editSavedCard(ctx, { blocks: [
    { type: "heading", size: 2, text: "🗑 Удалить сохранёнку?" },
    { type: "paragraph", text: "Это действие нельзя отменить." },
    savedButtons([{ text: "Да, удалить", data: "saved:rich:delete_confirm:" + id, style: "danger" }, { text: "Отмена", data: "saved:rich:view:" + id }]),
  ] });
});
savedRichComposer.callbackQuery(/^saved:rich:delete_confirm:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  await ctx.answerCallbackQuery();
  const deleted = await deleteSavedItem(user.id, Number(ctx.match[1]));
  const items = await listSavedItems(user.id);
  await editSavedCard(ctx, savedListCard(items, "ALL", 0));
  if (!deleted) await ctx.reply("Запись уже была удалена.");
});
savedRichComposer.callbackQuery(/^saved:rich:comment:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const id = Number(ctx.match[1]);
  if (!await beginSavedComment(user.id, id, "ADD")) {
    await ctx.answerCallbackQuery({ text: "Сохранёнка не найдена.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery();
  const message = ctx.callbackQuery.message;
  if (!message) return;
  await editSavedCard(ctx, { blocks: [
    { type: "heading", size: 2, text: "💬 Комментарий к сохранёнке" },
    { type: "paragraph", text: "Отправьте комментарий отдельным сообщением. Он будет привязан к этой записи." },
    savedButtons([{ text: "❌ Отмена", data: "saved:rich:comment_cancel", style: "danger" }]),
  ] });
  await setSavedCommentPrompt(user.id, message.chat.id, message.message_id);
});
savedRichComposer.callbackQuery("saved:rich:comment_cancel", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const pending = await getSavedCommentSession(user.id);
  if (pending?.pendingInputMessageIds.length && ctx.callbackQuery.message) await deleteInputMessagesSafely(ctx.api, ctx.callbackQuery.message.chat.id, pending.pendingInputMessageIds);
  await cancelSavedComment(user.id);
  await ctx.answerCallbackQuery({ text: "Добавление комментария отменено." });
  const items = await listSavedItems(user.id);
  await editSavedCard(ctx, savedMenuCard(items.length, await countUnsortedSavedItems(user.id)));
});
savedRichComposer.callbackQuery(/^saved:input:comment_skip:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const id = Number(ctx.match[1]);
  const pending = await getSavedCommentSession(user.id);
  if (!pending || pending.mode !== "ADD" || pending.savedItemId !== id) {
    await ctx.answerCallbackQuery({ text: "Этот запрос уже завершён.", show_alert: true });
    return;
  }
  if (pending.pendingInputMessageIds.length && ctx.callbackQuery.message) await deleteInputMessagesSafely(ctx.api, ctx.callbackQuery.message.chat.id, pending.pendingInputMessageIds);
  await cancelSavedComment(user.id);
  await ctx.answerCallbackQuery({ text: "Сохранено без комментария." });
  await editSavedCard(ctx, { blocks: [
    { type: "heading", size: 2, text: "🔖 Ссылка сохранена" },
    { type: "paragraph", text: "Комментарий пропущен. Его можно добавить или изменить позже в карточке сохранёнки." },
    savedButtons([{ text: "Открыть запись", data: "saved:rich:view:" + id }, { text: "К сохранёнкам", data: "menu:saved" }]),
  ] });
});
savedRichComposer.callbackQuery("saved:rich:bulk", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const items = await listSavedItems(user.id);
  if (!items.length) { await ctx.answerCallbackQuery({ text: "Список пуст." }); return; }
  const active = await getSession(user.id);
  if (active && active.step !== SessionStep.IDLE) {
    await ctx.answerCallbackQuery({ text: "Сначала завершите или отмените текущий сценарий.", show_alert: true });
    return;
  }
  await setSessionStep(user.id, SessionStep.IDLE, { ids: [] });
  await ctx.answerCallbackQuery();
  await renderSavedBulk(ctx, user.id, []);
});
async function renderSavedBulk(ctx: any, userId: number, selected: number[]): Promise<void> {
  const items = await listSavedItems(userId);
  const blocks: InputRichBlock[] = [
    { type: "heading", size: 2, text: "🗑 Массовое удаление" },
    { type: "paragraph", text: "Выбрано: " + selected.length + ". Отметьте записи для удаления." },
  ];
  for (const [index, item] of items.entries()) {
    const label = item.type === "LINK" ? "🔗 Ссылка" : item.type === "PHOTO" ? "🖼️ Фото" : "🎞️ GIF";
    blocks.push(savedButtons([{ text: (selected.includes(item.id) ? "☑️ " : "☐ ") + "#" + (index + 1) + " " + label, data: "saved:rich:bulk_toggle:" + item.id }]));
  }
  blocks.push(savedButtons([{ text: "🗑 Удалить выбранные (" + selected.length + ")", data: "saved:rich:bulk_confirm", style: "danger" }]));
  blocks.push(savedButtons([{ text: "❌ Отмена", data: "menu:saved" }]));
  await editSavedCard(ctx, { blocks });
}
savedRichComposer.callbackQuery(/^saved:rich:bulk_toggle:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const id = Number(ctx.match[1]);
  const items = await listSavedItems(user.id);
  if (!items.some((item) => item.id === id)) {
    await ctx.answerCallbackQuery({ text: "Эта сохранёнка больше недоступна.", show_alert: true });
    return;
  }
  const session = await getSession(user.id);
  const draft = (session?.draft as { ids?: number[] } | null) ?? {};
  const ids = new Set(draft.ids ?? []);
  ids.has(id) ? ids.delete(id) : ids.add(id);
  const selected = Array.from(ids);
  await setSessionStep(user.id, SessionStep.IDLE, { ids: selected });
  await ctx.answerCallbackQuery();
  await renderSavedBulk(ctx, user.id, selected);
});
savedRichComposer.callbackQuery("saved:rich:bulk_confirm", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const session = await getSession(user.id);
  const ids = (session?.draft as { ids?: number[] } | null)?.ids ?? [];
  if (!ids.length) { await ctx.answerCallbackQuery({ text: "Ничего не выбрано.", show_alert: true }); return; }
  await ctx.answerCallbackQuery();
  let deleted = 0;
  for (const id of ids) if (await deleteSavedItem(user.id, id)) deleted++;
  await clearSession(user.id);
  const items = await listSavedItems(user.id);
  await editSavedCard(ctx, savedListCard(items, "ALL", 0));
  await ctx.reply("🗑 Удалено сохранёнок: " + deleted + ".");
}
);

function cardButtons(itemId: number, awaitingComment: boolean) {
  if (awaitingComment) {
    return {
      type: "buttons" as const,
      buttons: [
        { text: "❌ Отменить комментарий", callback_data: "saved:sort:rich:comment_cancel", style: "danger" as const },
        { text: "⏹ Завершить", callback_data: "saved:sort:rich:stop" },
      ],
      align: "center" as const,
    };
  }
  return {
    type: "buttons" as const,
    buttons: [
      { text: "❤️ Нравится", callback_data: "saved:sort:rich:like:" + itemId, style: "success" as const },
      { text: "👎 Не нравится", callback_data: "saved:sort:rich:dislike:" + itemId, style: "danger" as const },
      { text: "⏹ Стоп", callback_data: "saved:sort:rich:stop" },
    ],
    align: "center" as const,
  };
}

function renderSavedCard(
  item: SavedItem,
  number: number,
  remaining: number,
  options: { awaitingComment?: boolean; notice?: string } = {},
): InputRichMessage {
  const blocks: InputRichBlock[] = [
    {
      type: "heading",
      size: 2,
      text: "🔖 Сохранёнка #" + number,
    },
    {
      type: "paragraph",
      text: "Сортировка · осталось в очереди: " + remaining,
    },
  ];

  if (options.notice) {
    blocks.push({ type: "paragraph", text: options.notice });
  }

  if (item.type === "LINK") {
    blocks.push({
      type: "paragraph",
      text: item.url
        ? [{ type: "url", text: item.url, url: item.url }]
        : "Ссылка отсутствует.",
    });
  } else if (item.type === "PHOTO" && item.fileId) {
    blocks.push({ type: "photo", photo: { type: "photo", media: item.fileId } });
  } else if (item.type === "GIF" && item.fileId) {
    blocks.push({ type: "animation", animation: { type: "animation", media: item.fileId } });
  } else {
    blocks.push({ type: "paragraph", text: "Файл этой сохранёнки недоступен." });
  }

  if (item.comment) {
    blocks.push({ type: "paragraph", text: "💬 Комментарий: " + item.comment });
  }
  if (options.awaitingComment) {
    blocks.push({
      type: "paragraph",
      text: "❤️ Вы отметили запись как понравившуюся. Напишите комментарий отдельным сообщением — он обязателен.",
    });
  }

  blocks.push(cardButtons(item.id, options.awaitingComment === true));
  return { blocks };
}

function renderFinishedCard(message: string): InputRichMessage {
  return {
    blocks: [
      { type: "heading", size: 2, text: "🎉 Сортировка завершена" },
      { type: "paragraph", text: message },
      {
        type: "buttons",
        buttons: [
          { text: "🔖 К сохранёнкам", callback_data: "menu:saved" },
          { text: "🏠 Главное меню", callback_data: "menu:main" },
        ],
        align: "center",
      },
    ],
  };
}

async function editCard(
  api: any,
  chatId: number,
  messageId: number,
  userId: number,
  item: SavedItem,
  options: { awaitingComment?: boolean; notice?: string } = {},
): Promise<void> {
  const items = await listSavedItems(userId);
  const number = items.findIndex((entry) => entry.id === item.id) + 1;
  const remaining = await countUnsortedSavedItems(userId);
  await api.editMessageText(
    chatId,
    messageId,
    renderSavedCard(item, number > 0 ? number : item.id, remaining, options),
  );
}

async function refreshSessionCard(api: any, session: SavedSortSession, notice?: string): Promise<void> {
  const item = await getOwnedSavedItem(session.userId, session.currentItemId);
  if (!item) {
    if (session.status !== "PROCESSING") {
      await finishCard(api, session, "Текущая запись больше недоступна. Запустите сортировку заново из меню сохранёнок.");
    }
    return;
  }
  await editCard(api, session.chatId, session.messageId, session.userId, item, {
    awaitingComment: session.status === "AWAITING_COMMENT",
    notice,
  });
}

async function recoverProcessingSession(api: any, session: SavedSortSession): Promise<void> {
  if (session.status !== "PROCESSING") {
    await refreshSessionCard(api, session);
    return;
  }

  const pendingComment = await getSavedCommentSession(session.userId);
  let current = await getOwnedSavedItem(session.userId, session.currentItemId);
  if (pendingComment?.mode === "SORT" && pendingComment.savedItemId === session.currentItemId) {
    if (current && !current.sortedAt) {
      const awaiting = await transitionSavedSortSession(
        session.userId,
        session.chatId,
        session.messageId,
        session.currentItemId,
        "PROCESSING",
        "AWAITING_COMMENT",
      );
      if (awaiting) {
        await editCard(api, session.chatId, session.messageId, session.userId, current, {
          awaitingComment: true,
          notice: "Восстановлен незавершённый запрос комментария.",
        });
        return;
      }
    }
    await cancelSavedComment(session.userId);
  }

  if (current && !current.sortedAt) {
    const restored = await transitionSavedSortSession(
      session.userId,
      session.chatId,
      session.messageId,
      session.currentItemId,
      "PROCESSING",
      "ACTIVE",
    );
    if (restored) {
      await editCard(api, session.chatId, session.messageId, session.userId, current, {
        notice: "Предыдущее действие было прервано. Продолжаем сортировку.",
      });
    }
    return;
  }

  const next = await getNextUnsortedSavedItem(session.userId);
  if (!next) {
    await finishCard(api, session, "Все сохранёнки обработаны. Понравившиеся записи остались в списке.");
    return;
  }
  const advanced = await advanceSavedSortSession(
    session.userId,
    session.chatId,
    session.messageId,
    session.currentItemId,
    next.id,
    "PROCESSING",
  );
  if (advanced) {
    await editCard(api, session.chatId, session.messageId, session.userId, next, {
      notice: "Предыдущее удаление завершено. Продолжаем сортировку.",
    });
  }
}

async function finishCard(api: any, session: SavedSortSession, message: string): Promise<void> {
  if (session.status !== "PROCESSING") {
    const claimed = await transitionSavedSortSession(
      session.userId,
      session.chatId,
      session.messageId,
      session.currentItemId,
      session.status,
      "PROCESSING",
    );
    if (!claimed) return;
  }
  await cancelSavedComment(session.userId);
  const finished = await finishSavedSortSession(session.userId, session.chatId, session.messageId);
  if (!finished) return;
  await api.editMessageText(session.chatId, session.messageId, renderFinishedCard(message));
}

async function advanceCard(
  api: any,
  session: SavedSortSession,
  expectedStatus: "PROCESSING" | "AWAITING_COMMENT",
  notice: string,
): Promise<void> {
  const next = await getNextUnsortedSavedItem(session.userId);
  if (!next) {
    await finishCard(api, session, "Все сохранёнки обработаны. Понравившиеся записи остались в списке.");
    return;
  }
  const advanced = await advanceSavedSortSession(
    session.userId,
    session.chatId,
    session.messageId,
    session.currentItemId,
    next.id,
    expectedStatus,
  );
  if (!advanced) return;
  await editCard(api, session.chatId, session.messageId, session.userId, next, { notice });
}

async function getMatchingSession(ctx: any, userId: number, itemId?: number): Promise<SavedSortSession | null> {
  const message = ctx.callbackQuery?.message;
  if (!message) return null;
  const session = await getSavedSortSession(userId);
  if (!session || session.chatId !== message.chat.id || session.messageId !== message.message_id) return null;
  if (itemId !== undefined && session.currentItemId !== itemId) {
    await refreshSessionCard(ctx.api, session);
    return null;
  }
  return session;
}

savedRichComposer.callbackQuery("saved:sort:rich:start", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const message = ctx.callbackQuery.message;
  if (!message) {
    await ctx.reply("Не удалось определить сообщение для запуска сортировки. Откройте /saved и попробуйте ещё раз.");
    return;
  }

  const pendingComment = await getSavedCommentSession(user.id);
  const existing = await getSavedSortSession(user.id);
  if (existing) {
    if (existing.status === "PROCESSING") {
      await recoverProcessingSession(ctx.api, existing);
      return;
    }
    if (existing.status === "AWAITING_COMMENT") {
      const current = await getOwnedSavedItem(user.id, existing.currentItemId);
      if (pendingComment?.mode === "SORT" && pendingComment.savedItemId === existing.currentItemId && current && !current.sortedAt) {
        await refreshSessionCard(ctx.api, existing, "Ожидается комментарий к этой записи.");
        await ctx.reply("❤️ Напишите комментарий к сохранёнке. Он обязателен для завершения лайка.");
        return;
      }
      if (pendingComment?.mode === "ADD") {
        await ctx.reply("Сначала завершите или отмените ожидающий комментарий в другом сценарии сохранёнок.");
        return;
      }
      if (pendingComment?.mode === "SORT") await cancelSavedComment(user.id);

      if (current && !current.sortedAt) {
        const restored = await transitionSavedSortSession(
          user.id,
          existing.chatId,
          existing.messageId,
          existing.currentItemId,
          "AWAITING_COMMENT",
          "ACTIVE",
        );
        if (restored) {
          await editCard(ctx.api, existing.chatId, existing.messageId, user.id, current, {
            notice: "Предыдущий запрос комментария прерван. Можно продолжить сортировку.",
          });
        }
        return;
      }

      const next = await getNextUnsortedSavedItem(user.id);
      if (!next) {
        await finishCard(ctx.api, existing, "Предыдущий комментарий уже сохранён. Все записи обработаны.");
        return;
      }
      const advanced = await advanceSavedSortSession(
        user.id,
        existing.chatId,
        existing.messageId,
        existing.currentItemId,
        next.id,
        "AWAITING_COMMENT",
      );
      if (advanced) {
        await editCard(ctx.api, existing.chatId, existing.messageId, user.id, next, {
          notice: "Предыдущий комментарий уже сохранён. Продолжаем сортировку.",
        });
      }
      return;
    }
    if (pendingComment) {
      await ctx.reply("Сначала завершите или отмените ожидающий комментарий в текущем сценарии сохранёнок.");
      return;
    }
    await refreshSessionCard(ctx.api, existing, "Продолжаем ранее начатую Rich-сортировку.");
    return;
  }
  if (pendingComment) {
    await ctx.reply("Сначала завершите или отмените ожидающий комментарий в текущем сценарии сохранёнок.");
    return;
  }

  const item = await getNextUnsortedSavedItem(user.id);
  if (!item) {
    await ctx.editMessageText("🎉 Все сохранёнки уже отсортированы.");
    return;
  }

  const all = await listSavedItems(user.id);
  const number = all.findIndex((entry) => entry.id === item.id) + 1;
  const remaining = await countUnsortedSavedItems(user.id);
  const chatId = message.chat.id;

  let richMessage: { message_id: number };
  try {
    richMessage = await ctx.api.sendRichMessage(chatId, renderSavedCard(item, number, remaining));
  } catch (error) {
    console.error("Could not send Rich saved sorting card:", error instanceof Error ? error.message : String(error));
    await ctx.reply("Telegram не смог отправить Rich-карточку. Попробуйте классическую сортировку.");
    return;
  }

  try {
    await createSavedSortSession(user.id, chatId, richMessage.message_id, item.id);
  } catch (error) {
    console.error("Could not create Rich saved sorting session:", error instanceof Error ? error.message : String(error));
    try {
      await ctx.api.editMessageText(
        chatId,
        richMessage.message_id,
        renderFinishedCard("Не удалось создать сессию сортировки. Проверьте применение миграции 0006 и попробуйте снова."),
      );
    } catch (editError) {
      console.error("Could not mark failed Rich card:", editError instanceof Error ? editError.message : String(editError));
    }
    await ctx.reply("Не удалось запустить Rich-сортировку. Проверьте, что миграция 0006 применена, или используйте классическую сортировку.");
  }
});

savedRichComposer.callbackQuery(/^saved:sort:rich:like:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const itemId = Number(ctx.match[1]);
  const session = await getMatchingSession(ctx, user.id, itemId);
  if (!session) {
    if (ctx.callbackQuery.message) await ctx.answerCallbackQuery({ text: "Эта карточка уже неактуальна.", show_alert: true });
    return;
  }
  const item = await getOwnedSavedItem(user.id, itemId);
  if (!item || item.sortedAt) {
    await ctx.answerCallbackQuery({ text: "Запись уже обработана или удалена.", show_alert: true });
    return;
  }
  const claimed = await transitionSavedSortSession(
    user.id, session.chatId, session.messageId, itemId, "ACTIVE", "PROCESSING",
  );
  if (!claimed) {
    await ctx.answerCallbackQuery({ text: "Это действие уже обрабатывается.", show_alert: true });
    return;
  }
  const started = await beginSavedComment(user.id, itemId, "SORT");
  if (!started) {
    await transitionSavedSortSession(
      user.id, session.chatId, session.messageId, itemId, "PROCESSING", "ACTIVE",
    );
    await ctx.answerCallbackQuery({ text: "Не удалось начать комментарий.", show_alert: true });
    return;
  }
  const awaiting = await transitionSavedSortSession(
    user.id, session.chatId, session.messageId, itemId, "PROCESSING", "AWAITING_COMMENT",
  );
  if (!awaiting) {
    await cancelSavedComment(user.id);
    await ctx.answerCallbackQuery({ text: "Сортировка уже изменилась. Попробуйте ещё раз.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery({ text: "Запись понравилась." });
  await editCard(ctx.api, session.chatId, session.messageId, user.id, item, { awaitingComment: true });
  await ctx.reply("❤️ Напишите комментарий к сохранёнке. Он обязателен для завершения лайка.");
});

savedRichComposer.callbackQuery(/^saved:sort:rich:dislike:(\d+)$/, async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const itemId = Number(ctx.match[1]);
  const session = await getMatchingSession(ctx, user.id, itemId);
  if (!session) {
    if (ctx.callbackQuery.message) await ctx.answerCallbackQuery({ text: "Эта карточка уже неактуальна.", show_alert: true });
    return;
  }
  const claimed = await transitionSavedSortSession(
    user.id, session.chatId, session.messageId, itemId, "ACTIVE", "PROCESSING",
  );
  if (!claimed) {
    await ctx.answerCallbackQuery({ text: "Это действие уже обрабатывается.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery({ text: "Запись удалена." });
  await deleteSavedItem(user.id, itemId);
  await advanceCard(ctx.api, session, "PROCESSING", "👎 Запись удалена из сохранёнок.");
});

savedRichComposer.callbackQuery("saved:sort:rich:comment_cancel", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const session = await getMatchingSession(ctx, user.id);
  if (!session) {
    await ctx.answerCallbackQuery({ text: "Сортировка уже завершена.", show_alert: true });
    return;
  }
  if (session.status !== "AWAITING_COMMENT") {
    await ctx.answerCallbackQuery({ text: "Карточка уже обновилась. Показываю актуальную запись." });
    await refreshSessionCard(ctx.api, session);
    return;
  }
  const claimed = await transitionSavedSortSession(
    user.id, session.chatId, session.messageId, session.currentItemId, "AWAITING_COMMENT", "PROCESSING",
  );
  if (!claimed) {
    await ctx.answerCallbackQuery({ text: "Действие уже изменилось.", show_alert: true });
    return;
  }
  const pendingComment = await getSavedCommentSession(user.id);
  if (pendingComment?.pendingInputMessageIds.length) await deleteInputMessagesSafely(ctx.api, session.chatId, pendingComment.pendingInputMessageIds);
  await cancelSavedComment(user.id);
  const changed = await transitionSavedSortSession(
    user.id, session.chatId, session.messageId, session.currentItemId, "PROCESSING", "ACTIVE",
  );
  if (!changed) {
    await ctx.answerCallbackQuery({ text: "Действие уже изменилось.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery({ text: "Комментарий отменён. Запись осталась в очереди." });
  await refreshSessionCard(ctx.api, { ...session, status: "ACTIVE" }, "Комментарий отменён. Запись осталась в очереди сортировки.");
});

savedRichComposer.callbackQuery("saved:sort:rich:stop", async (ctx) => {
  const user = await getOrCreateUser(BigInt(ctx.from.id));
  const session = await getMatchingSession(ctx, user.id);
  if (!session) {
    await ctx.answerCallbackQuery({ text: "Сортировка уже завершена.", show_alert: true });
    return;
  }
  if (session.status === "PROCESSING") {
    await ctx.answerCallbackQuery({ text: "Сейчас обрабатывается действие. Нажмите «Стоп» ещё раз через секунду.", show_alert: true });
    return;
  }
  const claimed = await transitionSavedSortSession(
    user.id,
    session.chatId,
    session.messageId,
    session.currentItemId,
    session.status,
    "PROCESSING",
  );
  if (!claimed) {
    await ctx.answerCallbackQuery({ text: "Сейчас обрабатывается другое действие. Нажмите «Стоп» ещё раз через секунду.", show_alert: true });
    return;
  }
  const pendingComment = await getSavedCommentSession(user.id);
  if (pendingComment?.pendingInputMessageIds.length) await deleteInputMessagesSafely(ctx.api, session.chatId, pendingComment.pendingInputMessageIds);
  await cancelSavedComment(user.id);
  const finished = await finishSavedSortSession(user.id, session.chatId, session.messageId);
  if (!finished) {
    await ctx.answerCallbackQuery({ text: "Сортировка уже завершена.", show_alert: true });
    return;
  }
  await ctx.answerCallbackQuery({ text: "Сортировка остановлена." });
  await ctx.api.editMessageText(
    session.chatId,
    session.messageId,
    renderFinishedCard("Сортировка остановлена. Необработанные записи остались в очереди."),
  );
});

export async function handleSavedRichTextInput(ctx: any, userId: number): Promise<boolean> {
  const pendingComment = await getSavedCommentSession(userId);
  if (pendingComment?.mode === "ADD") {
    const comment = ctx.message?.text as string | undefined;
    if (!comment || comment.startsWith("/")) return false;
    if (!comment.trim()) {
      await trackSavedCommentInputMessage(userId, ctx.message.message_id);
      if (pendingComment.chatId !== null && pendingComment.messageId !== null) await ctx.api.editMessageText(pendingComment.chatId, pendingComment.messageId, { blocks: [{ type: "heading", size: 2, text: "⚠️ Пустой комментарий" }, { type: "paragraph", text: "Комментарий не может быть пустым. Отправьте текст ещё раз." }, savedButtons([{ text: "❌ Отмена", data: "saved:rich:comment_cancel", style: "danger" }])] });
      else await ctx.reply("Комментарий не может быть пустым.");
      return true;
    }
    if (comment.length > 1000) {
      await trackSavedCommentInputMessage(userId, ctx.message.message_id);
      if (pendingComment.chatId !== null && pendingComment.messageId !== null) await ctx.api.editMessageText(pendingComment.chatId, pendingComment.messageId, { blocks: [{ type: "heading", size: 2, text: "⚠️ Слишком длинный комментарий" }, { type: "paragraph", text: "Максимум — 1000 символов. Отправьте сокращённый текст." }, savedButtons([{ text: "❌ Отмена", data: "saved:rich:comment_cancel", style: "danger" }])] });
      else await ctx.reply("Комментарий слишком длинный. Максимум — 1000 символов.");
      return true;
    }
    const result = await savePendingSavedComment(userId, comment.trim());
    if (!result?.saved) {
      await ctx.reply("Не удалось сохранить комментарий: запись больше недоступна.");
    } else if (pendingComment.chatId !== null && pendingComment.messageId !== null) {
      const item = await getOwnedSavedItem(userId, pendingComment.savedItemId);
      if (item) {
        const allItems = await listSavedItems(userId);
        await ctx.api.editMessageText(
          pendingComment.chatId,
          pendingComment.messageId,
          savedDetailCard(item, allItems.findIndex((entry) => entry.id === item.id) + 1),
        );
      }
      await deleteInputMessagesSafely(ctx.api, ctx.chat.id, [...pendingComment.pendingInputMessageIds, ctx.message.message_id]);
    } else {
      await ctx.reply("✅ Комментарий сохранён.");
      await deleteInputMessagesSafely(ctx.api, ctx.chat.id, [...pendingComment.pendingInputMessageIds, ctx.message.message_id]);
    }
    return true;
  }
  const session = await getSavedSortSession(userId);
  if (!session) return false;
  if (session.status === "PROCESSING") {
    await ctx.reply("Сейчас обрабатывается действие в сортировке. Подождите немного и отправьте сообщение ещё раз.");
    return true;
  }
  if (session.status !== "AWAITING_COMMENT") return false;

  const text = ctx.message?.text as string | undefined;
  if (!text) return false;
  if (text.startsWith("/")) {
    await ctx.reply("Сначала напишите комментарий или отмените его кнопкой в карточке.");
    return true;
  }
  if (!text.trim()) {
    await trackSavedCommentInputMessage(userId, ctx.message.message_id);
    await refreshSessionCard(ctx.api, session, "⚠️ Комментарий не может быть пустым. Введите текст или отмените действие в карточке.");
    return true;
  }
  if (text.length > 1000) {
    await trackSavedCommentInputMessage(userId, ctx.message.message_id);
    await refreshSessionCard(ctx.api, session, "⚠️ Комментарий слишком длинный. Максимум — 1000 символов.");
    return true;
  }

  const claimed = await transitionSavedSortSession(
    userId, session.chatId, session.messageId, session.currentItemId, "AWAITING_COMMENT", "PROCESSING",
  );
  if (!claimed) {
    await ctx.reply("Действие уже обрабатывается. Подождите немного и попробуйте снова.");
    return true;
  }

  const pending = await getSavedCommentSession(userId);
  if (!pending || pending.mode !== "SORT" || pending.savedItemId !== session.currentItemId) {
    await transitionSavedSortSession(
      userId, session.chatId, session.messageId, session.currentItemId, "PROCESSING", "ACTIVE",
    );
    await ctx.reply("Не удалось найти ожидающий комментарий. Карточка возвращена в очередь сортировки.");
    await refreshSessionCard(ctx.api, { ...session, status: "ACTIVE" });
    return true;
  }

  const result = await savePendingSavedComment(userId, text.trim());
  if (!result?.saved || result.mode !== "SORT") {
    const current = await getOwnedSavedItem(userId, session.currentItemId);
    if (current && !current.sortedAt) {
      await transitionSavedSortSession(
        userId, session.chatId, session.messageId, session.currentItemId, "PROCESSING", "ACTIVE",
      );
      await refreshSessionCard(ctx.api, { ...session, status: "ACTIVE" }, "Комментарий не сохранился. Попробуйте ещё раз.");
    } else {
      await advanceCard(ctx.api, { ...session, status: "PROCESSING" }, "PROCESSING", "Запись уже обработана или удалена. Продолжаем сортировку.");
    }
    await ctx.reply("Не удалось сохранить комментарий: запись больше недоступна.");
    return true;
  }

  await advanceCard(ctx.api, { ...session, status: "PROCESSING" }, "PROCESSING", "✅ Комментарий сохранён. Запись добавлена в понравившиеся.");
  await deleteInputMessagesSafely(ctx.api, ctx.chat.id, [...pending.pendingInputMessageIds, ctx.message.message_id]);
  return true;
}
