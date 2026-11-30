-- Pegas v2.5 Scheduling & Evolution Migration (observe mode + audit logs)
PRAGMA foreign_keys = ON;

ALTER TABLE schedules
  ADD COLUMN dispatch_mode TEXT NOT NULL DEFAULT 'auto'
  CHECK (dispatch_mode IN ('off', 'observe', 'auto'));

ALTER TABLE desks
  ADD COLUMN dispatch_mode TEXT NOT NULL DEFAULT 'auto'
  CHECK (dispatch_mode IN ('off', 'observe', 'auto'));

CREATE TABLE IF NOT EXISTS observe_audit_logs (
  id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('schedule', 'desk', 'webhook')),
  source_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_observe_audit_created
  ON observe_audit_logs(source_kind, created_at DESC);
