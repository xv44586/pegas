import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ArtifactKind, ProjectArtifactMetadata, Run, Task, TimelineEvent } from '@pegas/contracts';
import type { TransactionManager } from '../db.js';
import { listPendingFollowUpRows, updateTimelineEventMetadataRow } from './task-followup-repo.js';
import type { PrivacyMasker } from '../../domain/privacy-masker.js';

export interface ArtifactRow {
  id: string;
  taskId: string;
  runId: string | null;
  kind: ArtifactKind;
  title: string;
  filePath: string;
  mimeType: string;
  createdAt: string;
  project?: ProjectArtifactMetadata;
}

export interface AuditEntryRow {
  id: number;
  taskId: string;
  runId: string;
  entryType: string;
  summary: string;
  detailJson: string;
  createdAt: string;
}

export class TaskRepository {
  constructor(
    private readonly tx: TransactionManager,
    private readonly masker: PrivacyMasker,
  ) {}

  listTasks(limit = 50): Task[] {
    const rows = this.tx.db
      .prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?')
      .all(Math.min(limit, 200)) as Array<Record<string, unknown>>;
    return rows.map(mapTask);
  }

  listActiveTasks(): Task[] {
    const rows = this.tx.db
      .prepare("SELECT * FROM tasks WHERE status IN ('clarifying', 'queued', 'running', 'waiting_approval', 'waiting_continue') ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapTask);
  }

  getTask(id: string): Task | null {
    const row = this.tx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapTask(row) : null;
  }

  insertTask(task: Task): void {
    this.tx.db
      .prepare(`
        INSERT INTO tasks (
          id, project_id, title, intent, clarified_goal, workspace_mode_json, worker_profile, execution_mode, executor_id,
          status, merged_at, reopened_count, upstream_task_ids_json, active_run_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        task.id, task.projectId, task.title, task.intent, task.clarifiedGoal,
        JSON.stringify(task.workspaceMode), task.workerProfile ?? 'general', task.executionMode ?? 'standard',
        task.executorId, task.status, task.mergedAt,
        task.reopenedCount, JSON.stringify(task.upstreamTaskIds), task.activeRunId, task.createdAt, task.updatedAt,
      );
  }

  updateTaskStatus(taskId: string, status: Task['status'], activeRunId?: string | null): void {
    const now = new Date().toISOString();
    if (activeRunId !== undefined) {
      this.tx.db
        .prepare('UPDATE tasks SET status = ?, active_run_id = ?, updated_at = ? WHERE id = ?')
        .run(status, activeRunId, now, taskId);
    } else {
      this.tx.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, now, taskId);
    }
  }

  updateTaskExecutor(taskId: string, executorId: string): void {
    this.tx.db.prepare('UPDATE tasks SET executor_id = ?, updated_at = ? WHERE id = ?').run(executorId, new Date().toISOString(), taskId);
  }

  updateTaskWorkspace(taskId: string, patch: { projectId?: string | null; workspaceMode?: Task['workspaceMode'] }): void {
    const now = new Date().toISOString();
    this.tx.run(() => {
      if (patch.projectId !== undefined) {
        this.tx.db.prepare('UPDATE tasks SET project_id = ?, updated_at = ? WHERE id = ?').run(patch.projectId, now, taskId);
      }
      if (patch.workspaceMode !== undefined) {
        this.tx.db
          .prepare('UPDATE tasks SET workspace_mode_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(patch.workspaceMode), now, taskId);
      }
    });
  }

  markTaskMerged(taskId: string): void {
    const now = new Date().toISOString();
    this.tx.db.prepare('UPDATE tasks SET merged_at = ?, updated_at = ? WHERE id = ?').run(now, now, taskId);
  }

  incrementReopened(taskId: string, runId: string, executorId?: string): void {
    const now = new Date().toISOString();
    if (executorId) {
      this.tx.db
        .prepare("UPDATE tasks SET status = 'running', executor_id = ?, reopened_count = reopened_count + 1, active_run_id = ?, updated_at = ? WHERE id = ?")
        .run(executorId, runId, now, taskId);
    } else {
      this.tx.db
        .prepare("UPDATE tasks SET status = 'running', reopened_count = reopened_count + 1, active_run_id = ?, updated_at = ? WHERE id = ?")
        .run(runId, now, taskId);
    }
  }

  updateTaskGoal(taskId: string, goal: string): void {
    this.tx.db.prepare('UPDATE tasks SET clarified_goal = ? WHERE id = ?').run(goal, taskId);
  }

  insertRun(run: Run): void {
    this.tx.db
      .prepare(`
        INSERT INTO runs (
          id, task_id, executor_id, execution_mode, status, parent_run_id, trigger_kind, trigger_instruction,
          pgid, lease_expires_at, branch_name, worktree_path, worktree_cleaned_at, executor_session_ref,
          context_snapshot_path, summary, error_message, started_at, finished_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = excluded.status, executor_id = excluded.executor_id,
          parent_run_id = COALESCE(runs.parent_run_id, excluded.parent_run_id),
          trigger_kind = CASE WHEN runs.trigger_kind = 'initial' THEN excluded.trigger_kind ELSE runs.trigger_kind END,
          trigger_instruction = COALESCE(runs.trigger_instruction, excluded.trigger_instruction),
          pgid = excluded.pgid, branch_name = excluded.branch_name, worktree_path = excluded.worktree_path,
          context_snapshot_path = excluded.context_snapshot_path, started_at = excluded.started_at
        WHERE runs.task_id = excluded.task_id AND excluded.status = 'running'
          AND (runs.status = 'queued' OR (runs.status = 'running' AND runs.started_at IS NULL))
      `)
      .run(
        run.id, run.taskId, run.executorId, run.executionMode, run.status,
        run.parentRunId ?? null, run.triggerKind ?? 'initial', run.triggerInstruction ?? null,
        run.pgid, run.leaseExpiresAt, run.branchName, run.worktreePath, run.worktreeCleanedAt,
        run.executorSessionRef, run.contextSnapshotPath, run.summary, run.errorMessage,
        run.startedAt, run.finishedAt, run.createdAt,
      );
  }

  claimQueuedRun(taskId: string, runId: string): boolean {
    return this.tx.run(() => {
      const claimed = this.tx.db.prepare(`
        UPDATE runs SET status = 'running' WHERE id = ? AND task_id = ? AND status = 'queued'
          AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND active_run_id = ? AND status = 'queued')
      `).run(runId, taskId, taskId, runId).changes;
      if (claimed === 0) return false;
      this.updateTaskStatus(taskId, 'running', runId);
      return true;
    });
  }

  finishRun(runId: string, status: Run['status'], summary: string | null, errorMessage: string | null): void {
    const now = new Date().toISOString();
    this.tx.db
      .prepare('UPDATE runs SET status = ?, summary = ?, error_message = ?, finished_at = ? WHERE id = ?')
      .run(status, summary, errorMessage, now, runId);
  }

  completeActiveRun(taskId: string, runId: string, summary: string, at: string): boolean {
    return this.tx.run(() => {
      const run = this.tx.db.prepare(`
        UPDATE runs SET status = 'succeeded', summary = ?, error_message = NULL, finished_at = ?
        WHERE id = ? AND task_id = ? AND status = 'running'
          AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND active_run_id = ? AND status = 'running')
      `).run(summary, at, runId, taskId, taskId, runId);
      if (run.changes === 0) return false;
      this.tx.db.prepare("UPDATE tasks SET status = 'completed', updated_at = ? WHERE id = ?").run(at, taskId);
      return true;
    });
  }

  updateRunSessionRef(runId: string, sessionRef: string): void {
    this.tx.db.prepare('UPDATE runs SET executor_session_ref = ? WHERE id = ?').run(sessionRef, runId);
  }

  listRunsByTask(taskId: string): Run[] {
    const rows = this.tx.db
      .prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at DESC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map(mapRun);
  }

  insertArtifact(a: ArtifactRow): void {
    let byteSize = 0;
    let sha256 = createHash('sha256').update(`${a.id}:${a.filePath}`).digest('hex');
    if (a.kind !== 'project' && a.filePath && existsSync(a.filePath)) {
      try {
        byteSize = statSync(a.filePath).size;
        sha256 = createHash('sha256').update(readFileSync(a.filePath)).digest('hex');
      } catch {
        // Keep fallback hash/size if file unreadable
      }
    }
    this.tx.db
      .prepare('INSERT OR REPLACE INTO artifacts (id, task_id, run_id, direction, kind, title, file_path, mime_type, byte_size, sha256, created_at, project_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.taskId, a.runId, 'outbound', a.kind, a.title, a.filePath, a.mimeType, byteSize, sha256, a.createdAt, a.project ? JSON.stringify(a.project) : null);
  }

  listArtifactsByTask(taskId: string): ArtifactRow[] {
    const rows = this.tx.db
      .prepare('SELECT id, task_id, run_id, kind, title, file_path, mime_type, created_at, project_json FROM artifacts WHERE task_id = ? ORDER BY created_at DESC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      runId: r.run_id ? String(r.run_id) : null,
      kind: String(r.kind) as ArtifactKind,
      title: String(r.title),
      filePath: String(r.file_path),
      mimeType: String(r.mime_type),
      createdAt: String(r.created_at),
      ...(typeof r.project_json === 'string' ? { project: JSON.parse(r.project_json) as ProjectArtifactMetadata } : {}),
    }));
  }

  listAuditByTask(taskId: string, limit = 100): AuditEntryRow[] {
    const rows = this.tx.db
      .prepare('SELECT id, task_id, run_id, entry_type, summary, detail_json, created_at FROM run_audit_entries WHERE task_id = ? ORDER BY id DESC LIMIT ?')
      .all(taskId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      taskId: String(r.task_id),
      runId: String(r.run_id),
      entryType: String(r.entry_type),
      summary: String(r.summary),
      detailJson: String(r.detail_json ?? '{}'),
      createdAt: String(r.created_at),
    }));
  }

  getRunDeliveryMetrics(runId: string, finishedAtIso: string): { durationMs: number | null; toolCount: number } {
    const runRow = this.tx.db
      .prepare('SELECT started_at FROM runs WHERE id = ?')
      .get(runId) as { started_at: string | null } | undefined;
    const toolRow = this.tx.db
      .prepare("SELECT COUNT(*) AS cnt FROM run_audit_entries WHERE run_id = ? AND entry_type = 'tool_call'")
      .get(runId) as { cnt: number } | undefined;
    const startedMs = runRow?.started_at ? Date.parse(runRow.started_at) : NaN;
    const finishedMs = Date.parse(finishedAtIso);
    const durationMs = Number.isFinite(startedMs) && Number.isFinite(finishedMs)
      ? Math.max(0, finishedMs - startedMs)
      : null;
    return { durationMs, toolCount: Number(toolRow?.cnt ?? 0) };
  }

  listTimelineEvents(limit = 100, taskId?: string): TimelineEvent[] {
    const rows = taskId
      ? (this.tx.db.prepare('SELECT * FROM timeline_events WHERE task_id = ? ORDER BY created_at DESC LIMIT ?').all(taskId, Math.min(limit, 300)) as Array<Record<string, unknown>>)
      : (this.tx.db.prepare('SELECT * FROM timeline_events ORDER BY created_at DESC LIMIT ?').all(Math.min(limit, 300)) as Array<Record<string, unknown>>);
    return rows.reverse().map((r) => ({
      id: String(r.id),
      taskId: r.task_id ? String(r.task_id) : null,
      runId: r.run_id ? String(r.run_id) : null,
      sourceChannel: String(r.source_channel) as TimelineEvent['sourceChannel'],
      externalMessageId: r.external_message_id ? String(r.external_message_id) : null,
      kind: String(r.kind) as TimelineEvent['kind'],
      content: String(r.content),
      steerConsumedByRunId: r.steer_consumed_by_run_id ? String(r.steer_consumed_by_run_id) : null,
      metadata: JSON.parse(String(r.metadata_json ?? '{}')),
      createdAt: String(r.created_at),
    }));
  }

  findTaskOriginMessage(taskId: string): Pick<TimelineEvent, 'id' | 'sourceChannel'> | null {
    const row = this.tx.db.prepare(`
      SELECT id, source_channel FROM timeline_events
      WHERE task_id = ? AND kind = 'user_message'
        AND (json_extract(metadata_json, '$.taskOrigin') = 1 OR source_channel = 'telegram')
      ORDER BY created_at, rowid LIMIT 1
    `).get(taskId) as { id: string; source_channel: TimelineEvent['sourceChannel'] } | undefined;
    return row ? { id: row.id, sourceChannel: row.source_channel } : null;
  }

  listConversationTimeline(limit = 100): TimelineEvent[] {
    const rows = this.tx.db.prepare(`
      WITH activity AS (
        SELECT id AS run_id, task_id, executor_id, 'run_started' AS kind, started_at AS at, '' AS reason
        FROM runs WHERE task_id IS NOT NULL AND started_at IS NOT NULL
        UNION ALL
        SELECT id, task_id, executor_id, 'run_failed', COALESCE(finished_at, created_at), error_message
        FROM runs WHERE task_id IS NOT NULL AND status = 'failed'
      )
      SELECT activity.*, tasks.title FROM activity JOIN tasks ON tasks.id = activity.task_id
      ORDER BY at DESC, run_id DESC, kind DESC LIMIT ?
    `).all(Math.min(limit, 300)) as Array<{
      run_id: string; task_id: string; executor_id: string; title: string;
      kind: 'run_started' | 'run_failed'; at: string; reason: string | null;
    }>;
    const runEvents = rows.reverse().map((row): TimelineEvent => ({
      id: `${row.kind === 'run_started' ? 'run-started' : 'run-failed'}:${row.run_id}`,
      taskId: row.task_id,
      runId: row.run_id,
      kind: row.kind,
      content: row.kind === 'run_started' ? 'Worker 已启动' : this.masker.mask(row.reason || 'Worker 执行失败。'),
      sourceChannel: 'web',
      externalMessageId: null,
      steerConsumedByRunId: null,
      metadata: { title: row.title, executorId: row.executor_id },
      createdAt: row.at,
    }));
    return [...this.listTimelineEvents(limit), ...runEvents].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  insertTimelineEvent(event: TimelineEvent): boolean {
    return this.tx.run(() => {
      const info = this.tx.db
        .prepare(`
          INSERT OR IGNORE INTO timeline_events (
            id, task_id, run_id, source_channel, external_message_id,
            kind, content, steer_consumed_by_run_id, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          event.id, event.taskId, event.runId, event.sourceChannel, event.externalMessageId,
          event.kind, event.content, event.steerConsumedByRunId, JSON.stringify(event.metadata), event.createdAt,
        );
      if (info.changes === 0) return false;
      const masked = this.masker.mask(event.content);
      this.tx.db
        .prepare('INSERT INTO timeline_events_fts (event_id, task_id, content) VALUES (?, ?, ?)')
        .run(event.id, event.taskId ?? '', masked);
      return true;
    });
  }

  findTaskIdByExternalMessage(channel: string, externalMessageId: string): string | null {
    const row = this.tx.db
      .prepare('SELECT task_id FROM timeline_events WHERE source_channel = ? AND external_message_id = ?')
      .get(channel, externalMessageId) as { task_id: string | null } | undefined;
    return row?.task_id ?? null;
  }

  findTimelineEventByExternalMessage(channel: string, externalMessageId: string): { taskId: string | null; kind: string } | null {
    const row = this.tx.db.prepare(`
      SELECT task_id, kind FROM timeline_events
      WHERE source_channel = ? AND external_message_id = ?
      ORDER BY created_at LIMIT 1
    `).get(channel, externalMessageId) as { task_id: string | null; kind: string } | undefined;
    return row ? { taskId: row.task_id, kind: row.kind } : null;
  }

  updateTimelineExternalMessage(eventId: string, externalMessageId: string): void {
    this.tx.db.prepare('UPDATE timeline_events SET external_message_id = ? WHERE id = ?').run(externalMessageId, eventId);
  }

  getTimelineEventById(eventId: string): TimelineEvent | null {
    const r = this.tx.db.prepare('SELECT * FROM timeline_events WHERE id = ?').get(eventId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      taskId: r.task_id ? String(r.task_id) : null,
      runId: r.run_id ? String(r.run_id) : null,
      sourceChannel: String(r.source_channel) as TimelineEvent['sourceChannel'],
      externalMessageId: r.external_message_id ? String(r.external_message_id) : null,
      kind: String(r.kind) as TimelineEvent['kind'],
      content: String(r.content),
      steerConsumedByRunId: r.steer_consumed_by_run_id ? String(r.steer_consumed_by_run_id) : null,
      metadata: JSON.parse(String(r.metadata_json ?? '{}')),
      createdAt: String(r.created_at),
    };
  }

  markTimelineEventSuperseded(eventId: string, supersededByEventId: string): void {
    const ev = this.getTimelineEventById(eventId);
    if (!ev) return;
    const nextMeta = { ...(ev.metadata ?? {}), supersededByEventId };
    this.tx.db.prepare('UPDATE timeline_events SET metadata_json = ? WHERE id = ?').run(JSON.stringify(nextMeta), eventId);
  }

  updateTimelineEventMetadata(eventId: string, patch: Record<string, unknown>, steerConsumedByRunId?: string | null): TimelineEvent | null {
    return updateTimelineEventMetadataRow(this.tx, (id) => this.getTimelineEventById(id), eventId, patch, steerConsumedByRunId);
  }

  listPendingFollowUps(taskId: string): TimelineEvent[] {
    return listPendingFollowUpRows(this.tx, taskId);
  }

  markFollowUpsConsumed(
    eventIds: string[],
    consumedByRunId: string,
    followUpStatus: 'consumed_by_next_run' | 'consumed_by_steer' | 'superseded' = 'consumed_by_next_run',
  ): void {
    this.tx.run(() => {
      for (const id of eventIds) {
        this.updateTimelineEventMetadata(id, { followUpStatus }, consumedByRunId);
      }
    });
  }

  findReplyForUserEvent(userEventId: string, createdAt: string): TimelineEvent | null {
    const rows = this.tx.db.prepare(`
      SELECT * FROM timeline_events
      WHERE kind = 'assistant_reply' AND task_id IS NULL AND created_at >= ?
      ORDER BY created_at ASC LIMIT 5
    `).all(createdAt) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const meta = JSON.parse(String(r.metadata_json ?? '{}')) as Record<string, unknown>;
      if (meta.replyToEventId === userEventId || (!meta.supersededByEventId && !meta.replyToEventId)) {
        return {
          id: String(r.id), taskId: null, runId: null,
          sourceChannel: String(r.source_channel) as TimelineEvent['sourceChannel'],
          externalMessageId: r.external_message_id ? String(r.external_message_id) : null,
          kind: 'assistant_reply', content: String(r.content), steerConsumedByRunId: null,
          metadata: meta, createdAt: String(r.created_at),
        };
      }
    }
    return null;
  }

  listZombieRuns(): Run[] {
    const rows = this.tx.db
      .prepare("SELECT * FROM runs WHERE status IN ('running', 'queued')")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapRun);
  }

  markRunFailed(runId: string, errorMessage: string, attempt?: Pick<Run, 'taskId' | 'executorId' | 'executionMode'> & { expectedActiveRunId: string | null }): boolean {
    const now = new Date().toISOString();
    return this.tx.run(() => {
      const updated = this.tx.db
        .prepare("UPDATE runs SET status = 'failed', error_message = ?, finished_at = ? WHERE id = ? AND status IN ('running', 'queued')")
        .run(errorMessage, now, runId).changes;
      if (updated === 0) {
        if (!attempt) return false;
        const inserted = this.tx.db
          .prepare("INSERT INTO runs (id, task_id, executor_id, execution_mode, status, error_message, finished_at, created_at) VALUES (?, ?, ?, ?, 'failed', ?, ?, ?) ON CONFLICT(id) DO NOTHING")
          .run(runId, attempt.taskId, attempt.executorId, attempt.executionMode, errorMessage, now, now).changes;
        if (inserted === 0) return false;
      }
      this.tx.db
        .prepare("UPDATE tasks SET status = 'failed', active_run_id = ?, updated_at = ? WHERE (active_run_id = ? OR (id = ? AND active_run_id IS ?)) AND status IN ('running', 'queued')")
        .run(runId, now, runId, attempt?.taskId ?? null, attempt?.expectedActiveRunId ?? null);
      return true;
    });
  }
}

function mapTask(row: Record<string, unknown>): Task {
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
    reopenedCount: Number(row.reopened_count ?? 0),
    upstreamTaskIds: JSON.parse(String(row.upstream_task_ids_json ?? '[]')),
    activeRunId: row.active_run_id ? String(row.active_run_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRun(row: Record<string, unknown>): Run {
  return {
    id: String(row.id),
    taskId: row.task_id ? String(row.task_id) : null,
    executorId: String(row.executor_id),
    executionMode: (row.execution_mode ? String(row.execution_mode) : 'standard') as Run['executionMode'],
    status: String(row.status) as Run['status'],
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
