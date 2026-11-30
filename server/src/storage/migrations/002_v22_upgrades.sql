-- v2.2 (2026-11-29) incremental upgrades: zero new core tables
ALTER TABLE tasks ADD COLUMN worker_profile TEXT NOT NULL DEFAULT 'general';
ALTER TABLE tasks ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'standard';

ALTER TABLE runs ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'standard';

ALTER TABLE memories ADD COLUMN source_type TEXT NOT NULL DEFAULT 'model_inferred';
ALTER TABLE memories ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE memories ADD COLUMN source_event_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE memories ADD COLUMN deleted_at TEXT;
CREATE INDEX IF NOT EXISTS idx_memories_content_hash ON memories(scope, project_id, content_hash);

ALTER TABLE usage_records ADD COLUMN asked_model TEXT;
ALTER TABLE usage_records ADD COLUMN served_model TEXT;
ALTER TABLE usage_records ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN ttft_ms INTEGER;
ALTER TABLE usage_records ADD COLUMN duration_ms INTEGER;
ALTER TABLE usage_records ADD COLUMN is_estimated INTEGER NOT NULL DEFAULT 0;
