-- Pegas v2.3 Always-On Primitives Migration (SQLite WAL)
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS event_inbox (
  id                TEXT PRIMARY KEY,
  source_channel    TEXT NOT NULL CHECK (source_channel IN ('web', 'telegram', 'scheduler', 'webhook', 'internal')),
  event_type        TEXT NOT NULL CHECK (event_type IN ('user_message', 'approval_reply', 'timer_fired', 'webhook_event', 'system_event')),
  dedupe_key        TEXT UNIQUE,
  batch_key         TEXT NOT NULL,
  task_id           TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  payload_json      TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed', 'dead_letter')),
  batch_id          TEXT,
  available_at      TEXT NOT NULL,
  lease_owner       TEXT,
  lease_expires_at  TEXT,
  attempt_count     INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts      INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  last_error        TEXT,
  created_at        TEXT NOT NULL,
  processed_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_event_inbox_poll
  ON event_inbox (status, available_at, created_at)
  WHERE status IN ('pending', 'failed');

CREATE INDEX IF NOT EXISTS idx_event_inbox_batch_key
  ON event_inbox (batch_key, status, created_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_event_inbox_lease
  ON event_inbox (lease_expires_at)
  WHERE status = 'processing';

CREATE TABLE IF NOT EXISTS outbox_messages (
  id                   TEXT PRIMARY KEY,
  target_channel       TEXT NOT NULL CHECK (target_channel IN ('web', 'telegram', 'all')),
  priority             TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent', 'normal', 'digest', 'silent')),
  kind                 TEXT NOT NULL CHECK (kind IN ('assistant_reply', 'delivery_card', 'approval_request', 'clarification_question', 'followup_nudge', 'briefing_digest', 'system_alert')),
  task_id              TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  run_id               TEXT REFERENCES runs(id) ON DELETE SET NULL,
  timeline_event_id    TEXT REFERENCES timeline_events(id) ON DELETE SET NULL,
  dedupe_key           TEXT UNIQUE,
  summary_text         TEXT NOT NULL,
  payload_json         TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'deferred_dnd', 'sending', 'sent', 'suppressed', 'failed', 'dead_letter')),
  suppress_reason      TEXT CHECK (suppress_reason IS NULL OR suppress_reason IN ('read_on_other_channel', 'silent_run', 'rate_limited', 'merged_into_digest', 'task_cancelled')),
  deliver_after        TEXT NOT NULL,
  attempt_count        INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts         INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  external_message_id  TEXT,
  last_error           TEXT,
  created_at           TEXT NOT NULL,
  sent_at              TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_dispatch
  ON outbox_messages (status, deliver_after, priority, created_at)
  WHERE status IN ('pending', 'deferred_dnd', 'failed');

CREATE INDEX IF NOT EXISTS idx_outbox_past_messages
  ON outbox_messages (sent_at DESC, task_id)
  WHERE status = 'sent';

-- Upgrade schedules table with v2.3 unified schedule/follow_up columns
ALTER TABLE schedules ADD COLUMN created_by TEXT NOT NULL DEFAULT 'user';
ALTER TABLE schedules ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
ALTER TABLE schedules ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';
