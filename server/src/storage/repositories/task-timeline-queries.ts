import type { Run, Task, TimelineEvent } from '@pegas/contracts';
import type { PrivacyMasker } from '../../domain/privacy-masker.js';
import type { TransactionManager } from '../db.js';

const cmpCodepoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function queryRunReplySource(tx: TransactionManager, masker: PrivacyMasker, taskId: string, runId: string) {
  const row = tx.db.prepare(`
    SELECT e.id, e.created_at AS at, e.content FROM timeline_events e
    JOIN runs r ON r.task_id = e.task_id AND r.id = ?
    WHERE e.task_id = ? AND e.kind = 'user_message'
      AND (e.run_id = r.id OR (r.turn_id IS NOT NULL AND e.turn_id = r.turn_id)
        OR json_extract(e.metadata_json, '$.approvalRedirectRunId') = r.id)
      AND (json_extract(e.metadata_json, '$.approvalRedirectForRunId') IS NULL
        OR json_extract(e.metadata_json, '$.approvalRedirectRunId') = r.id)
      AND json_extract(e.metadata_json, '$.followUpMode') IS NULL
    ORDER BY e.created_at, e.id LIMIT 1
  `).get(runId, taskId) as { id: string; at: string; content: string } | undefined;
  return row ? { id: row.id, at: row.at, text: masker.mask(row.content).slice(0, 96) } : undefined;
}

export function queryTaskDelivery(
  tx: TransactionManager, task: Pick<Task, 'id' | 'activeRunId' | 'status'>, round: 'current' | 'previous',
): { id: string; runId: string } | null {
  if (round === 'current' && (task.status !== 'completed' || !task.activeRunId)) return null;
  const runMatch = round === 'current' ? '=' : 'IS NOT';
  const row = tx.db.prepare(`
    SELECT e.id, e.run_id AS runId
    FROM timeline_events e JOIN runs r ON r.id = e.run_id AND r.task_id = e.task_id
    WHERE e.task_id = ? AND e.kind = 'delivery_card' AND e.run_id ${runMatch} ?
    ORDER BY e.created_at DESC, e.id DESC LIMIT 1
  `).get(task.id, task.activeRunId) as { id: string; runId: string } | undefined;
  return row ?? null;
}

export function queryWorkerExitCandidates(tx: TransactionManager): Run[] {
  const rows = tx.db.prepare(`
    SELECT r.* FROM runs r
    LEFT JOIN tasks t ON t.id = r.task_id
    LEFT JOIN runs current ON current.id = t.active_run_id AND current.task_id = t.id
    LEFT JOIN kv_state workspace ON workspace.key = 'run.workspace.' || r.id
    WHERE r.task_id IS NOT NULL AND r.pgid > 1
      AND json_extract(workspace.value_json, '$.stopped') IS NOT 1
      AND (
        r.status = 'running'
        OR (r.status = 'waiting_approval' AND (
          current.id = r.id
          OR (current.parent_run_id = r.id AND current.trigger_kind = 'resume_child' AND current.status IN ('queued', 'running'))
        ))
        OR (r.status IN ('waiting_approval', 'cancelled', 'superseded') AND json_extract(workspace.value_json, '$.stopped') = 0)
      )
  `).all() as Array<Record<string, unknown>>;
  return rows.map(mapRun);
}

export function queryTaskReference(tx: TransactionManager, reference: string): Task[] {
  const exact = tx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(reference);
  if (exact) return [mapTask(exact)];
  if (reference.startsWith('task-')) return [];
  return tx.db.prepare('SELECT * FROM tasks WHERE instr(title, ?) > 0 LIMIT 2').all(reference).map(mapTask);
}

export function queryOtherTaskWithTitle(tx: TransactionManager, task: Pick<Task, 'id' | 'title'>, projectHint: string | null): boolean {
  return Boolean(tx.db.prepare(
    'SELECT 1 FROM tasks WHERE id <> ? AND trim(title) = ? AND (? IS NULL OR project_id = ?) LIMIT 1',
  ).get(task.id, task.title.trim(), projectHint, projectHint));
}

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
      SELECT (CASE status WHEN 'cancelled' THEN 'run-stopped:' ELSE 'run-failed:' END || id), id, task_id, turn_id, executor_id,
        CASE WHEN status = 'cancelled' OR EXISTS (SELECT 1 FROM run_audit_entries a
          WHERE a.run_id = runs.id AND a.task_id = runs.task_id AND a.entry_type = 'emergency_interrupted')
          THEN 'run_stopped' ELSE 'run_failed' END, COALESCE(finished_at, created_at), error_message
      FROM runs WHERE task_id IS NOT NULL AND status IN ('cancelled', 'failed')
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
    kind: 'run_started' | 'run_failed' | 'run_stopped'; at: string; reason: string | null;
  }>;
  const runEvents = rows.reverse().map((row): TimelineEvent => ({
    id: row.event_id,
    taskId: row.task_id,
    runId: row.run_id,
    turnId: row.turn_id ?? null,
    kind: row.kind === 'run_stopped' ? 'assistant_reply' : row.kind,
    content: row.kind === 'run_started' ? 'Worker 已启动' : row.kind === 'run_stopped'
      ? (row.event_id.startsWith('run-stopped:') ? '已手动中止本轮。' : masker.mask(row.reason || '全局急停已中断本轮。'))
      : masker.mask(row.reason || 'Worker 执行失败。'),
    sourceChannel: 'web',
    externalMessageId: null,
    steerConsumedByRunId: null,
    metadata: { title: row.title, executorId: row.executor_id, ...(row.kind === 'run_stopped' ? { runOutcome: 'stopped' } : {}) },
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

export function mapTask(row: Record<string, unknown>): Task {
  return {
    id: String(row.id),
    projectId: row.project_id ? String(row.project_id) : null,
    title: String(row.title),
    intent: String(row.intent),
    clarifiedGoal: row.clarified_goal ? String(row.clarified_goal) : null,
    workspaceMode: JSON.parse(String(row.workspace_mode_json)),
    workerProfile: (row.worker_profile ? String(row.worker_profile) : 'general') as Task['workerProfile'],
    executionMode: (row.execution_mode ? String(row.execution_mode) : 'standard') as Task['executionMode'],
    executorId: String(row.executor_id),
    status: String(row.status) as Task['status'],
    mergedAt: row.merged_at ? String(row.merged_at) : null,
    uiArchivedAt: row.ui_archived_at ? String(row.ui_archived_at) : null,
    reopenedCount: Number(row.reopened_count ?? 0),
    upstreamTaskIds: JSON.parse(String(row.upstream_task_ids_json ?? '[]')),
    ...(row.active_turn_id ? { activeTurnId: String(row.active_turn_id) } : {}),
    ...(row.interrupted_run_id ? { interruptedRunId: String(row.interrupted_run_id) } : {}),
    activeRunId: row.active_run_id ? String(row.active_run_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapRun(row: Record<string, unknown>): Run {
  return {
    id: String(row.id),
    taskId: row.task_id ? String(row.task_id) : null,
    executorId: String(row.executor_id),
    executionMode: (row.execution_mode ? String(row.execution_mode) : 'standard') as Run['executionMode'],
    status: String(row.status) as Run['status'],
    turnId: row.turn_id ? String(row.turn_id) : null,
    parentRunId: row.parent_run_id ? String(row.parent_run_id) : null,
    triggerKind: (row.trigger_kind ? String(row.trigger_kind) : 'initial') as NonNullable<Run['triggerKind']>,
    triggerInstruction: row.trigger_instruction ? String(row.trigger_instruction) : null,
    pgid: row.pgid !== null && row.pgid !== undefined ? Number(row.pgid) : null,
    leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
    branchName: row.branch_name ? String(row.branch_name) : null,
    worktreePath: row.worktree_path ? String(row.worktree_path) : null,
    worktreeCleanedAt: row.worktree_cleaned_at ? String(row.worktree_cleaned_at) : null,
    executorSessionRef: row.executor_session_ref ? String(row.executor_session_ref) : null,
    contextSnapshotPath: row.context_snapshot_path ? String(row.context_snapshot_path) : null,
    summary: row.summary ? String(row.summary) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    startedAt: row.started_at ? String(row.started_at) : null,
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    createdAt: String(row.created_at),
  };
}
