-- AO-08: Run-level thumbs up/down human feedback and Harness review log
CREATE TABLE IF NOT EXISTS run_feedback (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  task_id TEXT,
  event_id TEXT,
  rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
  reasons_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  executor_id TEXT,
  worker_profile TEXT,
  router_trace_json TEXT,
  context_snapshot_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_run_feedback_rating_created ON run_feedback(rating, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_feedback_task_id ON run_feedback(task_id);
CREATE INDEX IF NOT EXISTS idx_run_feedback_event_id ON run_feedback(event_id);
