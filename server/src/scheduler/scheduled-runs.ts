import { createHash } from 'node:crypto';
import { ReminderApprovalPrefix, type EventInboxRecord, type Run, type Task } from '@pegas/contracts';
import { bindTelegramTaskAccount } from '../channels/telegram/account.js';
import type { SseHub } from '../api/sse-hub.js';
import { bindRunWorkspacePolicy, type ApprovalPolicy } from '../domain/workspace-policy.js';
import type { RunManager } from '../executor/run-manager.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import { approvedFollowUpKey, approvedFollowUpTaskKey, followUpWorkspaceMatches, type ApprovedFollowUp } from './approved-followup.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

const scheduledRunPrefix = 'run-timer-';

export function isQueuedScheduledRun(run: Run): boolean {
  return run.status === 'queued' && run.id.startsWith(scheduledRunPrefix);
}

export class ScheduledRunDispatcher {
  constructor(
    private readonly ops: OpsRepository,
    private readonly tasks: TaskRepository,
    private readonly projects: ProjectRepository,
    private readonly runManager: Pick<RunManager, 'startRun'>,
    private readonly sse: SseHub,
    private readonly defaultExecutor: () => string,
    private readonly workspacePolicy?: () => ApprovalPolicy,
  ) {}

  async dispatch(event: EventInboxRecord): Promise<void> {
    const payload = event.payload;
    if (payload.kind !== 'timer_fired') return;
    const identity = createHash('sha256').update(event.dedupeKey ?? event.id).digest('hex').slice(0, 24);
    const taskId = `task-timer-${identity}`;
    const runId = `${scheduledRunPrefix}${identity}`;
    const result = this.ops.inTransaction(() => {
      const existing = this.tasks.getTask(taskId);
      if (existing) return { skipped: false as const, task: existing, originId: null };
      const plan = this.ops.getScheduleTarget(payload.scheduleId);
      if (plan?.dispatchMode !== 'auto') return null;

      const sourceId = event.taskId ?? plan.taskId;
      const source = sourceId ? this.tasks.getTask(sourceId) : null;
      const workerFollowUp = payload.scheduleId.startsWith(ReminderApprovalPrefix);
      const approval = workerFollowUp
        ? this.ops.getKv<ApprovedFollowUp>(approvedFollowUpKey(payload.scheduleId)) : null;
      if (workerFollowUp) {
        if (payload.timerKind !== 'follow_up' || !approval || !source || source.id !== approval.sourceTaskId) return null;
        const project = source.projectId ? this.projects.getById(source.projectId) : null;
        if (plan.projectId !== approval.projectId || !followUpWorkspaceMatches(approval, source, project)) {
          const eventId = `followup-skipped:${identity}`;
          const inserted = this.tasks.insertTimelineEvent({
            id: eventId, taskId: source.id, runId: null, sourceChannel: 'scheduler', externalMessageId: null,
            kind: 'assistant_reply', content: '原事项或项目工作区已变化，后台跟进未执行。请核对当前工作区后重新安排。',
            steerConsumedByRunId: null, metadata: { scheduleId: payload.scheduleId }, createdAt: new Date().toISOString(),
          });
          return inserted ? { skipped: true as const, eventId, taskId: source.id } : null;
        }
      }
      if (sourceId && !source) throw new Error(`Schedule ${payload.scheduleId} source task is unavailable.`);
      const projectId = payload.projectId ?? plan.projectId ?? source?.projectId ?? null;
      if (source && source.projectId !== projectId) throw new Error(`Schedule ${payload.scheduleId} task is outside its target project.`);
      const project = projectId ? this.projects.getById(projectId) : null;
      if (projectId && (!project || project.archivedAt)) {
        throw new Error(`Schedule ${payload.scheduleId} target project is unavailable.`);
      }

      const now = new Date().toISOString();
      const prompt = payload.prompt.trim() || 'Follow-up timer triggered';
      const newTask: Task = {
        id: taskId, projectId, title: `[跟进] ${prompt.slice(0, 48)}`,
        intent: prompt, clarifiedGoal: prompt,
        workspaceMode: approval?.workspaceMode ?? (source?.workspaceMode.kind === 'git_worktree' && source.projectId === projectId
          ? source.workspaceMode : { kind: 'none' }),
        workerProfile: source?.workerProfile ?? 'life_ops', executionMode: 'standard',
        executorId: this.defaultExecutor(),
        status: 'queued', mergedAt: null, reopenedCount: 0,
        upstreamTaskIds: source ? [source.id] : [], activeRunId: runId, createdAt: now, updatedAt: now,
      };
      this.tasks.insertTask(newTask);
      this.tasks.insertRun({
        id: runId, taskId, executorId: newTask.executorId, executionMode: 'standard', status: 'queued',
        pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: null, errorMessage: null,
        startedAt: null, finishedAt: null, createdAt: now,
      });
      if (this.workspacePolicy) bindRunWorkspacePolicy(this.ops, runId, this.workspacePolicy(), approval?.policy);
      this.ops.setKv(`schedule.run_origin.${runId}`, { scheduleId: payload.scheduleId, occurrenceKey: event.dedupeKey ?? event.id });
      this.ops.setKv(`schedule.task_origin.${taskId}`, { scheduleId: payload.scheduleId, occurrenceKey: event.dedupeKey ?? event.id });
      if (approval) {
        this.ops.setKv(approvedFollowUpTaskKey(taskId), approval);
        bindTelegramTaskAccount(this.ops, taskId, approval.telegramAccount ?? 'desktop-only');
      }
      const originId = `origin:${runId}`;
      this.tasks.insertTimelineEvent({
        id: originId, taskId, runId, sourceChannel: 'scheduler', externalMessageId: event.dedupeKey,
        kind: 'user_message', content: prompt, steerConsumedByRunId: null,
        metadata: { taskOrigin: true, inboxId: event.id, scheduleId: payload.scheduleId, scheduledFor: payload.scheduledFor },
        createdAt: now,
      });
      return { skipped: false as const, task: newTask, originId };
    });
    if (!result) return;
    if (result.skipped) {
      this.sse.broadcast({ type: 'timeline_updated', eventId: result.eventId, taskId: result.taskId });
      return;
    }
    if (result.originId) this.sse.broadcast({ type: 'timeline_updated', eventId: result.originId, taskId });
    await this.launch(result.task, runId);
  }

  async recover(run: Run): Promise<void> {
    const task = run.taskId ? this.tasks.getTask(run.taskId) : null;
    if (!task || task.activeRunId !== run.id || task.status !== 'queued') {
      this.tasks.markRunFailed(run.id, 'Scheduled run is no longer the active queued run.');
      return;
    }
    if (task.projectId) {
      const project = this.projects.getById(task.projectId);
      if (!project || project.archivedAt) {
        this.tasks.markRunFailed(run.id, 'Scheduled run target project is unavailable.');
        return;
      }
    }
    await this.launch(task, run.id);
  }

  private async launch(task: Task, runId: string): Promise<void> {
    if (task.activeRunId !== runId || task.status !== 'queued') return;
    this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'queued' });
    await this.runManager.startRun(task, runId, undefined, undefined, 'background', { durableQueue: true });
  }
}
