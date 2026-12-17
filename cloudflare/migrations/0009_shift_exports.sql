CREATE TABLE IF NOT EXISTS shift_exports (
  exportId TEXT PRIMARY KEY,
  ownerId INTEGER NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  expiresAt TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  FOREIGN KEY (ownerId) REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS shift_exports_expiresAt_idx ON shift_exports(expiresAt);
CREATE INDEX IF NOT EXISTS shift_exports_ownerId_idx ON shift_exports(ownerId);
