import { all, first } from "@/db/client";

export type SavedSortStatus = "ACTIVE" | "AWAITING_COMMENT" | "PROCESSING";
export type SavedSortSession = {
  userId: number;
  chatId: number;
  messageId: number;
  currentItemId: number;
  status: SavedSortStatus;
  createdAt: Date;
  updatedAt: Date;
};

type SavedSortSessionRow = Omit<SavedSortSession, "createdAt" | "updatedAt"> & {
  createdAt: string;
  updatedAt: string;
};

function mapSession(row: SavedSortSessionRow): SavedSortSession {
  return {
    ...row,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}

export async function getSavedSortSession(userId: number): Promise<SavedSortSession | null> {
  try {
    const row = await first<SavedSortSessionRow>(
      "SELECT userId, chatId, messageId, currentItemId, status, createdAt, updatedAt FROM saved_sort_sessions WHERE userId = ?",
      userId,
    );
    return row ? mapSession(row) : null;
  } catch (error) {
    // The feature flag keeps Rich sorting off until migration 0006 is applied.
    // Treat a missing table as "no Rich session" so legacy saved actions remain usable.
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table.*saved_sort_sessions/i.test(message)) return null;
    throw error;
  }
}

export async function createSavedSortSession(
  userId: number,
  chatId: number,
  messageId: number,
  currentItemId: number,
): Promise<void> {
  const now = new Date().toISOString();
  await all(
    `INSERT INTO saved_sort_sessions (userId, chatId, messageId, currentItemId, status, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)
     ON CONFLICT(userId) DO UPDATE SET
       chatId = excluded.chatId,
       messageId = excluded.messageId,
       currentItemId = excluded.currentItemId,
       status = 'ACTIVE',
       createdAt = excluded.createdAt,
       updatedAt = excluded.updatedAt
     RETURNING userId`,
    userId, chatId, messageId, currentItemId, now, now,
  );
}

export async function transitionSavedSortSession(
  userId: number,
  chatId: number,
  messageId: number,
  currentItemId: number,
  from: SavedSortStatus,
  to: SavedSortStatus,
): Promise<boolean> {
  const rows = await all<{ userId: number }>(
    `UPDATE saved_sort_sessions
     SET status = ?, updatedAt = ?
     WHERE userId = ? AND chatId = ? AND messageId = ? AND currentItemId = ? AND status = ?
     RETURNING userId`,
    to, new Date().toISOString(), userId, chatId, messageId, currentItemId, from,
  );
  return rows.length > 0;
}

export async function advanceSavedSortSession(
  userId: number,
  chatId: number,
  messageId: number,
  previousItemId: number,
  nextItemId: number,
  expectedStatus: SavedSortStatus,
): Promise<boolean> {
  const rows = await all<{ userId: number }>(
    `UPDATE saved_sort_sessions
     SET currentItemId = ?, status = 'ACTIVE', updatedAt = ?
     WHERE userId = ? AND chatId = ? AND messageId = ? AND currentItemId = ? AND status = ?
     RETURNING userId`,
    nextItemId, new Date().toISOString(), userId, chatId, messageId, previousItemId, expectedStatus,
  );
  return rows.length > 0;
}

export async function finishSavedSortSession(
  userId: number,
  chatId: number,
  messageId: number,
): Promise<boolean> {
  const rows = await all<{ userId: number }>(
    "DELETE FROM saved_sort_sessions WHERE userId = ? AND chatId = ? AND messageId = ? RETURNING userId",
    userId, chatId, messageId,
  );
  return rows.length > 0;
}
