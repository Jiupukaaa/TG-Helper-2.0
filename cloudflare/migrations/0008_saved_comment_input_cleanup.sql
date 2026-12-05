-- Keep failed comment attempts until a valid comment is saved or the flow is cancelled.
ALTER TABLE saved_item_comment_sessions ADD COLUMN pendingInputMessageIds TEXT NOT NULL DEFAULT '[]';
