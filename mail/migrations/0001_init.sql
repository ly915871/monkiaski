CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  message_id TEXT,
  direction TEXT DEFAULT 'in',
  from_addr TEXT,
  from_name TEXT,
  to_addr TEXT,
  subject TEXT,
  snippet TEXT,
  body_text TEXT,
  received_at INTEGER,
  read INTEGER DEFAULT 0,
  has_attachments INTEGER DEFAULT 0,
  size INTEGER,
  r2_key TEXT
);

CREATE INDEX IF NOT EXISTS idx_messages_received_at ON messages (received_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_read ON messages (read);
