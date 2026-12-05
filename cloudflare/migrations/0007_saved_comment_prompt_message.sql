-- Keep the Rich Message that asked for a new saved-link comment so it can be updated in place.
ALTER TABLE saved_item_comment_sessions ADD COLUMN chatId INTEGER;
ALTER TABLE saved_item_comment_sessions ADD COLUMN messageId INTEGER;
