import { acceptCurrentDelivery, assertTaskUnaccepted, successfulDeliveryRunId } from './task-delivery-acceptance.js';
import { mapRun, mapTask, mapTimelineEventRow, queryOtherTaskWithTitle, queryTaskReference, queryConversationTimeline, queryConversationTimelinePage, queryTaskEventsPage, queryTimelineEvents, queryWorkerExitCandidates } from './task-timeline-queries.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ArtifactKind, ProjectArtifactMetadata, Run, Task, TimelineEvent } from '@pegas/contracts';
import type { TransactionManager } from '../db.js';
import { listPendingFollowUpRows, updateTimelineEventMetadataRow } from './task-followup-repo.js';
import { HttpError } from '../../domain/errors.js';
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
    const rows = this.tx.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(Math.min(limit, 200)) as Array<Record<string, unknown>>;
    return rows.map(mapTask);
  }

  findTasksForReference(reference: string): Task[] {
    return queryTaskReference(this.tx, reference);
  }

  hasOtherTaskWithTitle(task: Pick<Task, 'id' | 'title'>, projectHint: string | null): boolean {
    return queryOtherTaskWithTitle(this.tx, task, projectHint);
  }

  listCompletedTasksByProject(projectId: string | null, taskId: string | null, limit = 20): Task[] {
    const capped = Math.min(Math.max(1, limit), 200);
    if (projectId !== null) {
      const rows = this.tx.db.prepare("SELECT * FROM tasks WHERE status = 'completed' AND project_id = ? ORDER BY updated_at DESC LIMIT ?").all(projectId, capped) as Array<Record<string, unknown>>;
      return rows.map(mapTask);
    }
    if (taskId !== null) {
      const rows = this.tx.db.prepare("SELECT * FROM tasks WHERE status = 'completed' AND id = ? ORDER BY updated_at DESC LIMIT ?").all(taskId, capped) as Array<Record<string, unknown>>;
      return rows.map(mapTask);
    }
    return [];
  }

  listActiveTasks(): Task[] {
    const rows = this.tx.db.prepare("SELECT * FROM tasks WHERE status IN ('clarifying', 'queued', 'running', 'waiting_approval', 'waiting_continue') ORDER BY updated_at DESC").all() as Array<Record<string, unknown>>;
    return rows.map(mapTask);
  }

  listOrphanActiveTasks(): Task[] {
    const rows = this.tx.db.prepare(`
      SELECT t.* FROM tasks t
      WHERE t.status IN ('running', 'queued')
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = t.active_run_id AND r.task_id = t.id AND r.status IN ('running', 'queued'))
      ORDER BY t.updated_at DESC
    `).all() as Array<Record<string, unknown>>;
    return rows.map(mapTask);
  }

  getTask(id: string): Task | null {
    const row = this.tx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapTask(row) : null;
  }

  insertTask(task: Task): void {
    this.tx.db.prepare(`
      INSERT INTO tasks (
        id, project_id, title, intent, clarified_goal, workspace_mode_json, worker_profile, execution_mode, executor_id,
        status, merged_at, reopened_count, upstream_task_ids_json, active_run_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id, task.projectId, task.title, task.intent, task.clarifiedGoal,
      JSON.stringify(task.workspaceMode), task.workerProfile ?? 'general', task.executionMode ?? 'standard',
      task.executorId, task.status, task.mergedAt,
      task.reopenedCount, JSON.stringify(task.upstreamTaskIds), task.activeRunId, task.createdAt, task.updatedAt,
    );
  }

  updateTaskStatus(taskId: string, status: Task['status'], activeRunId?: string | null): void {
    const now = new Date().toISOString();
    if (activeRunId !== undefined) {
      this.tx.db.prepare('UPDATE tasks SET status = ?, active_run_id = ?, updated_at = ? WHERE id = ?').run(status, activeRunId, now, taskId);
    } else {
      this.tx.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, now, taskId);
    }
  }

  updateTaskStatusIfActiveRun(taskId: string, status: Task['status'], expectedActiveRunId: string): boolean {
    const now = new Date().toISOString();
    const res = this.tx.db
      .prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND active_run_id = ? AND status NOT IN ('cancelled', 'completed', 'failed')")
      .run(status, now, taskId, expectedActiveRunId);
    return Number(res.changes) > 0;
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
        this.tx.db.prepare('UPDATE tasks SET workspace_mode_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(patch.workspaceMode), now, taskId);
      }
    });
  }

  markTaskMerged(taskId: string): void {
    const now = new Date().toISOString();
    this.tx.db.prepare('UPDATE tasks SET merged_at = ?, updated_at = ? WHERE id = ?').run(now, now, taskId);
  }

  getSuccessfulDeliveryRunId(task: Pick<Task, 'id' | 'status' | 'activeRunId'>): string | null {
    return successfulDeliveryRunId(this.tx, task);
  }

  acceptDelivery(taskId: string, expectedRunId: string) {
    return acceptCurrentDelivery(this.tx, taskId, expectedRunId);
  }

  setTaskUiArchived(taskId: string, archived: boolean, legacyMigration = false): Task | null {
    return this.tx.run(() => {
      const task = this.getTask(taskId);
      if (!task) return null;
      const key = `ui.archive.preference.${taskId}`;
      if (legacyMigration && (task.uiArchivedAt || this.tx.db.prepare('SELECT 1 FROM kv_state WHERE key = ?').get(key))) {
        return task;
      }
      const now = new Date().toISOString();
      if (!legacyMigration) {
        this.tx.db.prepare("INSERT INTO kv_state (key, value_json, updated_at) VALUES (?, 'true', ?) ON CONFLICT(key) DO NOTHING").run(key, now);
      }
      this.tx.db.prepare('UPDATE tasks SET ui_archived_at = ? WHERE id = ?').run(archived ? now : null, taskId);
      return this.getTask(taskId);
    });
  }

  claimTaskReopen(
    taskId: string,
    newRunId: string,
    opts?: { executorId?: string; expectedActiveRunId?: string | null; requireFailed?: boolean; requireUnaccepted?: boolean; targetStatus?: 'running' | 'queued' },
  ): { prevTask: Task; nextTask: Task } {
    return this.tx.run(() => {
      const prev = this.getTask(taskId);
      if (!prev) throw new HttpError(404, 'not_found', 'Task not found.');
      if (opts?.requireUnaccepted) assertTaskUnaccepted(prev);
      if (prev.activeRunId && this.getCurrentParkedRun(prev, prev.activeRunId, 'clarifying')) {
        throw new HttpError(409, 'clarification_reply_required', '请从这件事项的澄清卡回复。');
      }
      if (prev.status === 'waiting_approval') throw new HttpError(409, 'approval_decision_required', '请先处理该任务的审批卡，再继续运行。');
      if (prev.status === 'waiting_continue') throw new HttpError(409, 'budget_decision_required', '请先处理该任务的预算暂停决策卡，再继续运行。');
      if (opts?.requireFailed && prev.status !== 'failed') throw new HttpError(409, 'run_changed', '任务状态已更新，请刷新后查看最新运行。');
      const hasExpectedRun = opts?.expectedActiveRunId !== undefined;
      if (hasExpectedRun && prev.activeRunId !== opts?.expectedActiveRunId) throw new HttpError(409, 'run_changed', '任务运行轮次已变化，请刷新后重试。');
      const now = new Date().toISOString();
      const targetStatus = opts?.targetStatus ?? 'running';
      const changed = this.tx.db.prepare(`
        UPDATE tasks
        SET status = ?,
            executor_id = COALESCE(?, executor_id),
            reopened_count = reopened_count + 1,
            active_run_id = ?,
            updated_at = ?
        WHERE id = ?
          AND status NOT IN ('waiting_approval', 'waiting_continue')
          AND (? = 0 OR status = 'failed')
          AND (? = 0 OR active_run_id IS ?)
      `).run(
        targetStatus, opts?.executorId ?? null, newRunId, now, taskId,
        opts?.requireFailed ? 1 : 0, hasExpectedRun ? 1 : 0, opts?.expectedActiveRunId ?? null,
      ).changes;
      if (changed === 0) throw new HttpError(409, 'run_changed', '任务状态已更新，请刷新后重试。');
      return { prevTask: prev, nextTask: this.getTask(taskId)! };
    });
  }

  incrementReopened(taskId: string, runId: string, executorId?: string): void {
    const now = new Date().toISOString();
    if (executorId) {
      this.tx.db.prepare("UPDATE tasks SET status = 'running', executor_id = ?, reopened_count = reopened_count + 1, active_run_id = ?, updated_at = ? WHERE id = ?").run(executorId, runId, now, taskId);
    } else {
      this.tx.db.prepare("UPDATE tasks SET status = 'running', reopened_count = reopened_count + 1, active_run_id = ?, updated_at = ? WHERE id = ?").run(runId, now, taskId);
    }
  }

  updateTaskGoal(taskId: string, goal: string): void {
    this.tx.db.prepare('UPDATE tasks SET clarified_goal = ? WHERE id = ?').run(goal, taskId);
  }

  writeAheadQueuedRun(
    task: Task,
    runId: string,
    opts?: { parentRunId?: string | null; triggerKind?: Run['triggerKind']; triggerInstruction?: string | null },
  ): void {
    const now = new Date().toISOString();
    this.tx.run(() => {
      this.insertRun({
        id: runId, taskId: task.id, executorId: task.executorId, executionMode: task.executionMode ?? 'standard', status: 'queued',
        parentRunId: opts?.parentRunId ?? null, triggerKind: opts?.triggerKind ?? 'initial', triggerInstruction: opts?.triggerInstruction ?? null,
        pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: null, errorMessage: null, startedAt: null, finishedAt: null, createdAt: now,
      });
      this.updateTaskStatus(task.id, 'queued', runId);
    });
  }

  insertRun(run: Run): void {
    let resolvedTurnId = run.turnId ?? null;
    if (!resolvedTurnId) {
      if (run.triggerKind === 'resume_child' && run.parentRunId) {
        const parent = this.tx.db.prepare('SELECT turn_id, id FROM runs WHERE id = ?').get(run.parentRunId) as { turn_id: string | null; id: string } | undefined;
        resolvedTurnId = parent?.turn_id ?? parent?.id ?? run.parentRunId;
      } else {
        resolvedTurnId = run.id;
      }
    }
    this.tx.db.prepare(`
      INSERT INTO runs (
        id, task_id, turn_id, executor_id, execution_mode, status, parent_run_id, trigger_kind, trigger_instruction,
        pgid, lease_expires_at, branch_name, worktree_path, worktree_cleaned_at, executor_session_ref,
        context_snapshot_path, summary, error_message, started_at, finished_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, executor_id = excluded.executor_id,
        turn_id = COALESCE(runs.turn_id, excluded.turn_id),
        parent_run_id = COALESCE(runs.parent_run_id, excluded.parent_run_id),
        trigger_kind = CASE WHEN runs.trigger_kind = 'initial' THEN excluded.trigger_kind ELSE runs.trigger_kind END,
        trigger_instruction = COALESCE(runs.trigger_instruction, excluded.trigger_instruction),
        pgid = excluded.pgid, branch_name = excluded.branch_name, worktree_path = excluded.worktree_path,
        context_snapshot_path = excluded.context_snapshot_path, started_at = excluded.started_at
      WHERE runs.task_id = excluded.task_id AND excluded.status = 'running'
        AND (runs.status = 'queued' OR (runs.status = 'running' AND runs.started_at IS NULL))
    `).run(
      run.id, run.taskId, resolvedTurnId, run.executorId, run.executionMode, run.status,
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

  finishRun(runId: string, status: Run['status'], summary: string | null, errorMessage: string | null): boolean {
    const now = new Date().toISOString();
    const res = this.tx.db
      .prepare("UPDATE runs SET status = ?, summary = ?, error_message = ?, finished_at = ? WHERE id = ? AND status IN ('running', 'queued', 'waiting_approval')")
      .run(status, summary, errorMessage, now, runId);
    return Number(res.changes) > 0;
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

  getRun(id: string): Run | null {
    const row = this.tx.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapRun(row) : null;
  }
  getCurrentParkedRun(task: Task | null, runId: string, status: 'waiting_approval' | 'waiting_continue' | 'clarifying'): Run | null {
    if (task?.status !== status || task.activeRunId !== runId) return null;
    const run = this.getRun(runId);
    return run?.taskId === task.id && run.status === 'waiting_approval' ? run : null;
  }

  listRunsByTask(taskId: string): Run[] {
    const rows = this.tx.db.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at DESC').all(taskId) as Array<Record<string, unknown>>;
    return rows.map(mapRun);
  }
  findRunOrigin(runId: string): TimelineEvent | null {
    const row = this.tx.db.prepare("SELECT * FROM timeline_events WHERE run_id = ? AND kind = 'user_message' ORDER BY created_at, rowid LIMIT 1").get(runId);
    return row ? mapTimelineEventRow(row) : null;
  }
  setRunWorkspace(runId: string, worktreePath: string, branchName: string | null): void {
    this.tx.db.prepare('UPDATE runs SET worktree_path = ?, branch_name = ? WHERE id = ?')
      .run(worktreePath, branchName, runId);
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
      id: String(r.id), taskId: String(r.task_id), runId: r.run_id ? String(r.run_id) : null,
      kind: String(r.kind) as ArtifactKind, title: String(r.title), filePath: String(r.file_path),
      mimeType: String(r.mime_type), createdAt: String(r.created_at),
      ...(typeof r.project_json === 'string' ? { project: JSON.parse(r.project_json) as ProjectArtifactMetadata } : {}),
    }));
  }

  listAuditByTask(taskId: string, limit = 100): AuditEntryRow[] {
    const rows = this.tx.db
      .prepare('SELECT id, task_id, run_id, entry_type, summary, detail_json, created_at FROM run_audit_entries WHERE task_id = ? ORDER BY id DESC LIMIT ?')
      .all(taskId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id), taskId: String(r.task_id), runId: String(r.run_id),
      entryType: String(r.entry_type), summary: String(r.summary),
      detailJson: String(r.detail_json ?? '{}'), createdAt: String(r.created_at),
    }));
  }

  getRunDeliveryMetrics(runId: string, finishedAtIso: string): { durationMs: number | null; toolCount: number } {
    const runRow = this.tx.db.prepare('SELECT started_at FROM runs WHERE id = ?').get(runId) as { started_at: string | null } | undefined;
    const toolRow = this.tx.db.prepare("SELECT COUNT(*) AS cnt FROM run_audit_entries WHERE run_id = ? AND entry_type = 'tool_call'").get(runId) as { cnt: number } | undefined;
    const startedMs = runRow?.started_at ? Date.parse(runRow.started_at) : NaN;
    const finishedMs = Date.parse(finishedAtIso);
    const durationMs = Number.isFinite(startedMs) && Number.isFinite(finishedMs) ? Math.max(0, finishedMs - startedMs) : null;
    return { durationMs, toolCount: Number(toolRow?.cnt ?? 0) };
  }

  listTimelineEvents(limit = 100, taskId?: string, before?: string, beforeId?: string): TimelineEvent[] {
    return queryTimelineEvents(this.tx, limit, taskId, before, beforeId);
  }

  listTaskEventsPage(taskId: string, limit = 100, before?: string, beforeId?: string) {
    return queryTaskEventsPage(this.tx, taskId, limit, before, beforeId);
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

  listConversationTimeline(limit = 100, before?: string, beforeId?: string): TimelineEvent[] {
    return queryConversationTimeline(this.tx, this.masker, limit, before, beforeId);
  }

  listConversationTimelinePage(limit = 60, before?: string, beforeId?: string): {
    events: TimelineEvent[]; hasMore: boolean; oldestAt: string | null; oldestId: string | null;
  } {
    return queryConversationTimelinePage(this.tx, this.masker, limit, before, beforeId);
  }

  insertTimelineEvent(event: TimelineEvent): boolean {
    return this.tx.run(() => {
      const info = this.tx.db.prepare(`
        INSERT OR IGNORE INTO timeline_events (
          id, task_id, run_id, turn_id, source_channel, external_message_id,
          kind, content, steer_consumed_by_run_id, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        event.id, event.taskId, event.runId, event.turnId ?? null, event.sourceChannel, event.externalMessageId,
        event.kind, event.content, event.steerConsumedByRunId, JSON.stringify(event.metadata), event.createdAt,
      );
      if (info.changes === 0) return false;
      const masked = this.masker.mask(event.content);
      this.tx.db.prepare('INSERT INTO timeline_events_fts (event_id, task_id, content) VALUES (?, ?, ?)').run(event.id, event.taskId ?? '', masked);
      return true;
    });
  }

  findTaskIdByExternalMessage(channel: string, externalMessageId: string): string | null {
    const row = this.tx.db.prepare('SELECT task_id FROM timeline_events WHERE source_channel = ? AND external_message_id = ?').get(channel, externalMessageId) as { task_id: string | null } | undefined;
    return row?.task_id ?? null;
  }

  findTimelineEventByExternalMessage(channel: string, externalMessageId: string): { id: string; taskId: string | null; kind: string } | null {
    const row = this.tx.db.prepare('SELECT id, task_id, kind FROM timeline_events WHERE source_channel = ? AND external_message_id = ? ORDER BY created_at LIMIT 1').get(channel, externalMessageId) as { id: string; task_id: string | null; kind: string } | undefined;
    return row ? { id: row.id, taskId: row.task_id, kind: row.kind } : null;
  }

  updateTimelineExternalMessage(eventId: string, externalMessageId: string): void {
    this.tx.db.prepare('UPDATE timeline_events SET external_message_id = ? WHERE id = ?').run(externalMessageId, eventId);
  }

  getTimelineEventById(eventId: string): TimelineEvent | null {
    const r = this.tx.db.prepare('SELECT * FROM timeline_events WHERE id = ?').get(eventId) as Record<string, unknown> | undefined;
    return r ? mapTimelineEventRow(r) : null;
  }

  markTimelineEventSuperseded(eventId: string, supersededByEventId: string): void {
    this.updateTimelineEventMetadata(eventId, { supersededByEventId });
  }

  updateTimelineEventMetadata(eventId: string, patch: Record<string, unknown>, steerConsumedByRunId?: string | null): TimelineEvent | null {
    return updateTimelineEventMetadataRow(this.tx, (id) => this.getTimelineEventById(id), eventId, patch, steerConsumedByRunId);
  }

  listPendingFollowUps(taskId: string, replayableOnly = false): TimelineEvent[] {
    return listPendingFollowUpRows(this.tx, taskId, replayableOnly);
  }

  markFollowUpsConsumed(
    eventIds: string[],
    consumedByRunId: string,
    followUpStatus: 'consumed_by_next_run' | 'consumed_by_steer' | 'superseded' = 'consumed_by_next_run',
  ): void {
    this.tx.run(() => {
      for (const id of eventIds) this.updateTimelineEventMetadata(id, { followUpStatus }, consumedByRunId);
    });
  }

  findReplyForUserEvent(userEventId: string, createdAt: string): TimelineEvent | null {
    const rows = this.tx.db.prepare("SELECT * FROM timeline_events WHERE kind = 'assistant_reply' AND task_id IS NULL AND created_at >= ? ORDER BY created_at ASC LIMIT 5").all(createdAt) as Array<Record<string, unknown>>;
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
    const rows = this.tx.db.prepare("SELECT * FROM runs WHERE status IN ('running', 'queued')").all() as Array<Record<string, unknown>>;
    return rows.map(mapRun);
  }
  listWorkerExitCandidates(): Run[] { return queryWorkerExitCandidates(this.tx); }
  markRunFailed(runId: string, errorMessage: string, attempt?: Pick<Run, 'taskId' | 'executorId' | 'executionMode'> & { expectedActiveRunId: string | null }): boolean {
    const now = new Date().toISOString();
    return this.tx.run(() => {
      const updated = this.tx.db.prepare("UPDATE runs SET status = 'failed', error_message = ?, finished_at = ? WHERE id = ? AND status IN ('running', 'queued')").run(errorMessage, now, runId).changes;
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
