-- MEM-05: Timed memories (until / expires_at) and automatic expiry archival
ALTER TABLE memories ADD COLUMN expires_at TEXT;
ALTER TABLE memories ADD COLUMN archived_at TEXT;

CREATE INDEX IF NOT EXISTS idx_memories_expires_active
  ON memories(status, expires_at)
  WHERE expires_at IS NOT NULL;
