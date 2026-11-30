-- Pegas v2.3 Desk (书桌) Mechanism Tables

CREATE TABLE IF NOT EXISTS desks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  dir_path TEXT NOT NULL UNIQUE,
  role_id TEXT NOT NULL DEFAULT 'general',
  rules_filename TEXT NOT NULL DEFAULT 'DESK.md',
  output_dirname TEXT NOT NULL DEFAULT '_out',
  trigger_mode TEXT NOT NULL DEFAULT 'poll' CHECK (trigger_mode IN ('poll', 'fs_watch')),
  interval_min INTEGER NOT NULL DEFAULT 31 CHECK (interval_min BETWEEN 1 AND 1440),
  debounce_ms INTEGER NOT NULL DEFAULT 4000,
  approval_policy TEXT NOT NULL DEFAULT 'deny_on_prompt' CHECK (approval_policy IN ('deny_on_prompt', 'ask_human')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS desk_snapshots (
  desk_id TEXT NOT NULL REFERENCES desks(id) ON DELETE CASCADE,
  subdir TEXT NOT NULL,
  rule_hash TEXT NOT NULL,
  rule_snapshot TEXT NOT NULL,
  files_hash TEXT NOT NULL,
  files_manifest_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'in_progress', 'completed', 'skipped', 'failed', 'interrupted')),
  progress TEXT,
  last_note TEXT,
  last_run_id TEXT,
  last_checked_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (desk_id, subdir)
);

CREATE INDEX IF NOT EXISTS idx_desk_snapshots_status ON desk_snapshots(status, updated_at);
