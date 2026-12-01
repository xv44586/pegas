-- UI-09: Task-scoped Run lineage fields (backward-compatible nullable / default columns)
ALTER TABLE runs ADD COLUMN parent_run_id TEXT;
ALTER TABLE runs ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'initial';
ALTER TABLE runs ADD COLUMN trigger_instruction TEXT;

CREATE INDEX IF NOT EXISTS idx_runs_task_parent ON runs(task_id, parent_run_id, created_at);
