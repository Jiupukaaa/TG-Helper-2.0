-- Persistent state for the single-message Rich Messages saved-item sorter.
-- Kept separate from saved_item_comment_sessions and legacy bot sessions.

CREATE TABLE IF NOT EXISTS saved_sort_sessions (
  userId INTEGER PRIMARY KEY,
  chatId INTEGER NOT NULL,
  messageId INTEGER NOT NULL,
  currentItemId INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'AWAITING_COMMENT', 'PROCESSING')),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  UNIQUE (chatId, messageId)
);

CREATE INDEX IF NOT EXISTS saved_sort_sessions_currentItemId_idx
  ON saved_sort_sessions(currentItemId);
