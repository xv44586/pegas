-- UI-11: Outbox notification read/archive state for unified async Inbox (backward-compatible nullable columns)
ALTER TABLE outbox_messages ADD COLUMN read_at TEXT;
ALTER TABLE outbox_messages ADD COLUMN archived_at TEXT;

CREATE INDEX IF NOT EXISTS idx_outbox_inbox_feed
  ON outbox_messages (archived_at, read_at, created_at DESC);
