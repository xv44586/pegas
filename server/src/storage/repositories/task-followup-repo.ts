import type { TimelineEvent } from '@pegas/contracts';
import type { TransactionManager } from '../db.js';

export function updateTimelineEventMetadataRow(
  tx: TransactionManager,
  getById: (id: string) => TimelineEvent | null,
  eventId: string,
  patch: Record<string, unknown>,
  steerConsumedByRunId?: string | null,
): TimelineEvent | null {
  const ev = getById(eventId);
  if (!ev) return null;
  const nextMeta = { ...(ev.metadata ?? {}), ...patch };
  if (steerConsumedByRunId !== undefined) {
    tx.db
      .prepare('UPDATE timeline_events SET metadata_json = ?, steer_consumed_by_run_id = ? WHERE id = ?')
      .run(JSON.stringify(nextMeta), steerConsumedByRunId, eventId);
  } else {
    tx.db
      .prepare('UPDATE timeline_events SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify(nextMeta), eventId);
  }
  return getById(eventId);
}

export function listPendingFollowUpRows(tx: TransactionManager, taskId: string, replayableOnly = false): TimelineEvent[] {
  const rows = tx.db.prepare(`
    SELECT * FROM timeline_events
    WHERE task_id = ? AND kind = 'user_message' AND steer_consumed_by_run_id IS NULL
    ORDER BY created_at ASC
  `).all(taskId) as Array<Record<string, unknown>>;
  const results: TimelineEvent[] = [];
  for (const r of rows) {
    const meta = JSON.parse(String(r.metadata_json ?? '{}')) as Record<string, unknown>;
    if (replayableOnly && meta.v3SteerStatus) continue;
    const status = typeof meta.followUpStatus === 'string' ? meta.followUpStatus : null;
    if (status !== 'queued' && status !== 'steered') continue;
    results.push({
      id: String(r.id),
      taskId: r.task_id ? String(r.task_id) : null,
      runId: r.run_id ? String(r.run_id) : null,
      sourceChannel: String(r.source_channel) as TimelineEvent['sourceChannel'],
      externalMessageId: r.external_message_id ? String(r.external_message_id) : null,
      kind: String(r.kind) as TimelineEvent['kind'],
      content: String(r.content),
      steerConsumedByRunId: r.steer_consumed_by_run_id ? String(r.steer_consumed_by_run_id) : null,
      metadata: meta,
      createdAt: String(r.created_at),
    });
  }
  return results;
}
