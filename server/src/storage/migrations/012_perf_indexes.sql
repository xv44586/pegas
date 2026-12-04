-- Keep the raw schedule stamp as part of the occurrence identity.
CREATE INDEX IF NOT EXISTS idx_events_pending_followup
  ON timeline_events(task_id, created_at ASC)
  WHERE kind = 'user_message' AND steer_consumed_by_run_id IS NULL;

-- The sentinel sends unparseable legacy rows through the scheduler's repair path.
-- SQLite's relative "now" value cannot be used in an expression index.
CREATE INDEX IF NOT EXISTS idx_schedules_due_instant
  ON schedules(enabled, COALESCE(CASE WHEN lower(trim(next_run_at)) != 'now' THEN julianday(next_run_at) END, -1), next_run_at)
  WHERE dispatch_mode != 'off';
