import { Composer } from "grammy";
import type { InputRichBlock, InputRichMessage } from "grammy/types";
import { getOrCreateUser } from "@/bot/session";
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
} from "@/services/savedService";
import {
  advanceSavedSortSession,
  createSavedSortSession,
  finishSavedSortSession,
  getSavedSortSession,
  transitionSavedSortSession,
  type SavedSortSession,
} from "@/services/savedSortService";
import type { SavedItem } from "@/db/types";
import { env } from "@/lib/env";

export const savedRichComposer = new Composer();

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
  if (!env.SAVED_RICH_ENABLED) {
    await ctx.answerCallbackQuery({ text: "Rich-сортировка пока не включена.", show_alert: true });
    return;
  }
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
    await ctx.reply("Комментарий не может быть пустым. Введите текст или отмените действие в карточке.");
    return true;
  }
  if (text.length > 1000) {
    await ctx.reply("Комментарий слишком длинный. Максимум — 1000 символов.");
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
  return true;
}
