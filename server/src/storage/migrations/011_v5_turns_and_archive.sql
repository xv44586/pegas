ALTER TABLE tasks ADD COLUMN ui_archived_at TEXT;
ALTER TABLE runs ADD COLUMN turn_id TEXT;
ALTER TABLE timeline_events ADD COLUMN turn_id TEXT;

CREATE INDEX IF NOT EXISTS idx_runs_task_turn ON runs(task_id, turn_id);
CREATE INDEX IF NOT EXISTS idx_timeline_task_turn ON timeline_events(task_id, turn_id, created_at);
