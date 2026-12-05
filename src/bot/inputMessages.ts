import { getSession, setSessionStep, type SessionDraft } from "@/bot/session";

/**
 * Remember an incoming message while the current input step is still unresolved.
 * Invalid attempts stay visible until a later valid attempt succeeds.
 */
export async function trackPendingInputMessage(
  userId: number,
  chatId: number,
  messageId: number,
): Promise<void> {
  const session = await getSession(userId);
  if (!session) return;

  const draft = (session.draft ?? {}) as Record<string, unknown>;
  const boundChatId = typeof draft.inputChatId === "number"
    ? draft.inputChatId
    : typeof draft.richChatId === "number" ? draft.richChatId : undefined;
  if (boundChatId !== undefined && boundChatId !== chatId) return;

  const ids = Array.isArray(draft.pendingInputMessageIds)
    ? draft.pendingInputMessageIds.filter((id): id is number => Number.isInteger(id))
    : [];
  if (!ids.includes(messageId)) ids.push(messageId);

  await setSessionStep(userId, session.step, {
    ...draft,
    inputChatId: chatId,
    pendingInputMessageIds: ids,
  } as SessionDraft);
}

/**
 * Delete all failed attempts for the current field plus the successful message.
 * Call only after the value has been validated and persisted.
 */
export async function deletePendingInputMessages(
  api: { deleteMessage: (chatId: number, messageId: number) => Promise<unknown> },
  userId: number,
  chatId: number,
  successfulMessageId?: number,
): Promise<void> {
  const session = await getSession(userId);
  if (!session) return;

  const draft = (session.draft ?? {}) as Record<string, unknown>;
  const boundChatId = typeof draft.inputChatId === "number"
    ? draft.inputChatId
    : typeof draft.richChatId === "number" ? draft.richChatId : undefined;
  if (boundChatId !== undefined && boundChatId !== chatId) return;

  const ids = Array.isArray(draft.pendingInputMessageIds)
    ? draft.pendingInputMessageIds.filter((id): id is number => Number.isInteger(id))
    : [];
  if (successfulMessageId !== undefined && !ids.includes(successfulMessageId)) {
    ids.push(successfulMessageId);
  }

  for (const id of ids) {
    try {
      await api.deleteMessage(chatId, id);
    } catch (error) {
      // Telegram may reject deletion (permissions, age limit, or already deleted).
      // This must not interrupt a successfully persisted input flow.
      console.warn("Could not delete processed user input message:", {
        chatId,
        messageId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const nextDraft = { ...draft };
  delete nextDraft.pendingInputMessageIds;
  delete nextDraft.inputChatId;
  await setSessionStep(userId, session.step, nextDraft as SessionDraft);
}

/** Best-effort deletion for an input that was persisted without a multi-step draft. */
export async function deleteInputMessagesSafely(
  api: { deleteMessage: (chatId: number, messageId: number) => Promise<unknown> },
  chatId: number,
  messageIds: number[],
): Promise<void> {
  for (const messageId of [...new Set(messageIds)]) {
    try {
      await api.deleteMessage(chatId, messageId);
    } catch (error) {
      console.warn("Could not delete processed user input message:", {
        chatId,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function deleteInputMessageSafely(
  api: { deleteMessage: (chatId: number, messageId: number) => Promise<unknown> },
  chatId: number,
  messageId: number,
): Promise<void> {
  await deleteInputMessagesSafely(api, chatId, [messageId]);
}
