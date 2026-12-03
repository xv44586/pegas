import type { TimelineEvent } from '@pegas/contracts';
import type { PrivacyMasker } from '../../domain/privacy-masker.js';
import type { TransactionManager } from '../db.js';

const cmpCodepoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function mapTimelineEventRow(r: Record<string, unknown>): TimelineEvent {
  return {
    id: String(r.id),
    taskId: r.task_id ? String(r.task_id) : null,
    runId: r.run_id ? String(r.run_id) : null,
    turnId: r.turn_id ? String(r.turn_id) : null,
    sourceChannel: String(r.source_channel) as TimelineEvent['sourceChannel'],
    externalMessageId: r.external_message_id ? String(r.external_message_id) : null,
    kind: String(r.kind) as TimelineEvent['kind'],
    content: String(r.content),
    steerConsumedByRunId: r.steer_consumed_by_run_id ? String(r.steer_consumed_by_run_id) : null,
    metadata: JSON.parse(String(r.metadata_json ?? '{}')),
    createdAt: String(r.created_at),
  };
}

export function queryTimelineEvents(
  tx: TransactionManager,
  limit = 100,
  taskId?: string,
  before?: string,
  beforeId?: string,
): TimelineEvent[] {
  const capped = Math.max(1, Math.min(limit, 300));
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (taskId) {
    where.push('task_id = ?');
    params.push(taskId);
  }
  if (before && beforeId) {
    where.push('(created_at < ? OR (created_at = ? AND id < ?))');
    params.push(before, before, beforeId);
  } else if (before) {
    where.push('created_at < ?');
    params.push(before);
  }
  const sql = `SELECT * FROM timeline_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`;
  const rows = tx.db.prepare(sql).all(...params, capped) as Array<Record<string, unknown>>;
  return rows.reverse().map(mapTimelineEventRow);
}

export function queryTaskEventsPage(
  tx: TransactionManager,
  taskId: string,
  limit = 100,
  before?: string,
  beforeId?: string,
): { events: TimelineEvent[]; hasMore: boolean; oldestAt: string | null; oldestId: string | null } {
  const pageLimit = Math.max(1, Math.min(limit, 200));
  const probe = queryTimelineEvents(tx, pageLimit + 1, taskId, before, beforeId);
  const hasMore = probe.length > pageLimit;
  const events = hasMore ? probe.slice(probe.length - pageLimit) : probe;
  return { events, hasMore, oldestAt: events[0]?.createdAt ?? null, oldestId: events[0]?.id ?? null };
}

export function queryConversationTimeline(
  tx: TransactionManager,
  masker: PrivacyMasker,
  limit = 100,
  before?: string,
  beforeId?: string,
): TimelineEvent[] {
  const capped = Math.max(1, Math.min(limit, 300));
  const hasCompound = Boolean(before && beforeId);
  const whereClause = hasCompound
    ? 'WHERE (activity.at < ? OR (activity.at = ? AND activity.event_id < ?))'
    : before
      ? 'WHERE activity.at < ?'
      : '';
  const baseSql = `
    WITH activity AS (
      SELECT ('run-started:' || id) AS event_id, id AS run_id, task_id, turn_id, executor_id, 'run_started' AS kind, started_at AS at, '' AS reason
      FROM runs WHERE task_id IS NOT NULL AND started_at IS NOT NULL
      UNION ALL
      SELECT ('run-failed:' || id) AS event_id, id, task_id, turn_id, executor_id, 'run_failed', COALESCE(finished_at, created_at), error_message
      FROM runs WHERE task_id IS NOT NULL AND status = 'failed'
    )
    SELECT activity.*, tasks.title FROM activity JOIN tasks ON tasks.id = activity.task_id
    ${whereClause}
    ORDER BY at DESC, event_id DESC LIMIT ?
  `;
  const rows = (hasCompound
    ? tx.db.prepare(baseSql).all(before!, before!, beforeId!, capped)
    : before
      ? tx.db.prepare(baseSql).all(before, capped)
      : tx.db.prepare(baseSql).all(capped)) as Array<{
    event_id: string; run_id: string; task_id: string; turn_id: string | null; executor_id: string; title: string;
    kind: 'run_started' | 'run_failed'; at: string; reason: string | null;
  }>;
  const runEvents = rows.reverse().map((row): TimelineEvent => ({
    id: row.event_id,
    taskId: row.task_id,
    runId: row.run_id,
    turnId: row.turn_id ?? null,
    kind: row.kind,
    content: row.kind === 'run_started' ? 'Worker 已启动' : masker.mask(row.reason || 'Worker 执行失败。'),
    sourceChannel: 'web',
    externalMessageId: null,
    steerConsumedByRunId: null,
    metadata: { title: row.title, executorId: row.executor_id },
    createdAt: row.at,
  }));
  return [...queryTimelineEvents(tx, capped, undefined, before, beforeId), ...runEvents].sort(
    (a, b) => cmpCodepoint(a.createdAt, b.createdAt) || cmpCodepoint(a.id, b.id),
  );
}

export function queryConversationTimelinePage(
  tx: TransactionManager,
  masker: PrivacyMasker,
  limit = 60,
  before?: string,
  beforeId?: string,
): { events: TimelineEvent[]; hasMore: boolean; oldestAt: string | null; oldestId: string | null } {
  const pageLimit = Math.max(1, Math.min(limit, 200));
  const probe = queryConversationTimeline(tx, masker, pageLimit + 1, before, beforeId);
  const hasMore = probe.length > pageLimit;
  const events = hasMore ? probe.slice(probe.length - pageLimit) : probe;
  return { events, hasMore, oldestAt: events[0]?.createdAt ?? null, oldestId: events[0]?.id ?? null };
}
