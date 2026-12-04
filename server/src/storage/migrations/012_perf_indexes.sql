-- Pegas v2.5 Performance Indexes (Wave 2 Batch 2B)
-- Partial index for pending follow-up user messages on timeline_events
CREATE INDEX IF NOT EXISTS idx_events_pending_followup
  ON timeline_events(task_id, created_at ASC)
  WHERE kind = 'user_message' AND steer_consumed_by_run_id IS NULL;

UPDATE schedules SET next_run_at = strftime('%Y-%m-%dT%H:%M:%fZ', next_run_at) WHERE next_run_at GLOB '*[+-][0-9][0-9]:[0-9][0-9]';
