CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE kv_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  workspace_paths_json TEXT NOT NULL DEFAULT '[]',
  worktree_bootstrap_cmd TEXT,
  default_executor TEXT NOT NULL,
  merge_policy TEXT NOT NULL DEFAULT 'manual',
  allowed_connection_ids_json TEXT NOT NULL DEFAULT '[]',
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  title TEXT NOT NULL,
  intent TEXT NOT NULL,
  clarified_goal TEXT,
  workspace_mode_json TEXT NOT NULL,
  executor_id TEXT NOT NULL,
  status TEXT NOT NULL,
  merged_at TEXT,
  reopened_count INTEGER NOT NULL DEFAULT 0,
  upstream_task_ids_json TEXT NOT NULL DEFAULT '[]',
  active_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_tasks_status_updated ON tasks(status, updated_at DESC);
CREATE INDEX idx_tasks_project_status ON tasks(project_id, status);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  executor_id TEXT NOT NULL,
  status TEXT NOT NULL,
  pgid INTEGER,
  lease_expires_at TEXT,
  branch_name TEXT,
  worktree_path TEXT,
  worktree_cleaned_at TEXT,
  executor_session_ref TEXT,
  context_snapshot_path TEXT,
  summary TEXT,
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_runs_task_created ON runs(task_id, created_at DESC);
CREATE INDEX idx_runs_status ON runs(status);

CREATE TABLE timeline_events (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT REFERENCES runs(id),
  source_channel TEXT NOT NULL,
  external_message_id TEXT,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  steer_consumed_by_run_id TEXT REFERENCES runs(id),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_events_created ON timeline_events(created_at DESC);
CREATE INDEX idx_events_task_created ON timeline_events(task_id, created_at ASC);
CREATE UNIQUE INDEX idx_events_external_dedupe
  ON timeline_events(source_channel, external_message_id)
  WHERE external_message_id IS NOT NULL;

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  direction TEXT NOT NULL,
  event_id TEXT REFERENCES timeline_events(id),
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT REFERENCES runs(id),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  file_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_artifacts_task ON artifacts(task_id, created_at DESC);
CREATE INDEX idx_artifacts_event ON artifacts(event_id);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  action_kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_preview TEXT NOT NULL,
  status TEXT NOT NULL,
  resolution_note TEXT,
  consumed_by_run_id TEXT REFERENCES runs(id),
  resolved_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_approvals_status ON approvals(status, created_at ASC);

CREATE TABLE run_audit_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  entry_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_run ON run_audit_entries(run_id, id ASC);

CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id),
  tier TEXT NOT NULL DEFAULT 'archive',
  category TEXT NOT NULL DEFAULT 'fact',
  content TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '',
  source_task_id TEXT REFERENCES tasks(id),
  superseded_by TEXT REFERENCES memories(id),
  status TEXT NOT NULL,
  last_recalled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_memories_scope_tier_status ON memories(scope, project_id, tier, status);
CREATE INDEX idx_memories_source_task ON memories(source_task_id);

CREATE VIRTUAL TABLE memories_fts USING fts5(
  memory_id UNINDEXED,
  scope UNINDEXED,
  project_id UNINDEXED,
  content,
  keywords,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE timeline_events_fts USING fts5(
  event_id UNINDEXED,
  task_id UNINDEXED,
  content,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE tasks_artifacts_fts USING fts5(
  entity_type UNINDEXED,
  entity_id UNINDEXED,
  project_id UNINDEXED,
  title,
  body,
  tokenize = 'trigram'
);

CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  cron_or_run_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_schedules_due ON schedules(enabled, next_run_at ASC);

CREATE TABLE connections_and_capabilities (
  id TEXT PRIMARY KEY,
  entry_kind TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  install_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE usage_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id),
  task_id TEXT REFERENCES tasks(id),
  run_id TEXT REFERENCES runs(id),
  executor_id TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_usage_created ON usage_records(created_at DESC);
CREATE INDEX idx_usage_project_created ON usage_records(project_id, created_at DESC);
CREATE INDEX idx_usage_task ON usage_records(task_id);
CREATE INDEX idx_usage_model ON usage_records(provider, model, created_at DESC);
