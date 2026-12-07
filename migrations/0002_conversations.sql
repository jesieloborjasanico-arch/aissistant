-- Archived chat sessions.
-- worker.js also creates this table (and the messages.conversation_id column)
-- on first request, so this migration is safe on databases where the Worker has
-- already upgraded itself.
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT 'New chat',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  archived_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_conversations_user
  ON conversations(user_id, archived_at, updated_at);
