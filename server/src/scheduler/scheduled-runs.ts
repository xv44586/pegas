import { createHash } from 'node:crypto';
import type { EventInboxRecord, Run, Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import { bindRunWorkspacePolicy, type ApprovalPolicy } from '../domain/workspace-policy.js';
import type { RunManager } from '../executor/run-manager.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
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
      if (existing) return { task: existing, originId: null };
      const plan = this.ops.getScheduleTarget(payload.scheduleId);
      if (!plan) return null;
      if (plan.dispatchMode === 'observe') {
        this.ops.recordObserveAudit({
          sourceKind: 'schedule',
          sourceId: payload.scheduleId,
          decision: 'would accept',
          summary: `[observe] Queued timer event for schedule "${payload.scheduleId}" matched — would accept without creating Task`,
          detail: {
            scheduleId: payload.scheduleId,
            timerKind: payload.timerKind,
            projectId: payload.projectId ?? plan.projectId,
            prompt: payload.prompt,
            scheduledFor: payload.scheduledFor,
            deferredCheck: true,
          },
        });
        return null;
      }
      if (plan.dispatchMode !== 'auto') return null;

      const sourceId = event.taskId ?? plan.taskId;
      const source = sourceId ? this.tasks.getTask(sourceId) : null;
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
        workspaceMode: source?.workspaceMode.kind === 'git_worktree' && source.projectId === projectId
          ? source.workspaceMode : { kind: 'none' },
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
      if (this.workspacePolicy) bindRunWorkspacePolicy(this.ops, runId, this.workspacePolicy());
      const originId = `origin:${runId}`;
      this.tasks.insertTimelineEvent({
        id: originId, taskId, runId, sourceChannel: 'scheduler', externalMessageId: event.dedupeKey,
        kind: 'user_message', content: prompt, steerConsumedByRunId: null,
        metadata: { taskOrigin: true, inboxId: event.id, scheduleId: payload.scheduleId, scheduledFor: payload.scheduledFor },
        createdAt: now,
      });
      return { task: newTask, originId };
    });
    if (!result) return;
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
