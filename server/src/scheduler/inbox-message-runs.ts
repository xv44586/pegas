import { createHash } from 'node:crypto';
import type { EventInboxRecord, Run, Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import { bindRunWorkspacePolicy, type ApprovalPolicy } from '../domain/workspace-policy.js';
import type { RunManager } from '../executor/run-manager.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

const runPrefix = 'run-inbox-';

export function isQueuedInboxMessageRun(run: Run): boolean {
  return run.status === 'queued' && run.id.startsWith(runPrefix);
}

export class InboxMessageRuns {
  constructor(
    private readonly ops: OpsRepository,
    private readonly tasks: TaskRepository,
    private readonly runs: Pick<RunManager, 'startRun'>,
    private readonly sse: SseHub,
    private readonly defaultExecutor: () => string,
    private readonly workspacePolicy?: () => ApprovalPolicy,
  ) {}

  async dispatch(event: EventInboxRecord): Promise<void> {
    const payload = event.payload;
    if (payload.kind !== 'user_message' || payload.mode === 'chat') return;
    const prompt = payload.text.trim();
    if (!prompt) return;
    const identity = createHash('sha256').update(event.dedupeKey ?? event.id).digest('hex');
    const taskId = `task-${identity.slice(0, 12)}`;
    const runId = `${runPrefix}${identity.slice(0, 24)}`;
    const originId = `origin:${runId}`;

    const task = this.ops.inTransaction(() => {
      const existing = this.tasks.getTask(taskId);
      if (existing) return existing;
      const now = new Date().toISOString();
      const created: Task = {
        id: taskId, projectId: null, title: prompt.slice(0, 60), intent: prompt, clarifiedGoal: prompt,
        workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
        executorId: this.defaultExecutor(), status: 'queued', mergedAt: null, reopenedCount: 0,
        upstreamTaskIds: [], activeRunId: runId, createdAt: now, updatedAt: now,
      };
      this.tasks.insertTask(created);
      this.tasks.writeAheadQueuedRun(created, runId);
      if (this.workspacePolicy) bindRunWorkspacePolicy(this.ops, runId, this.workspacePolicy());
      this.tasks.insertTimelineEvent({
        id: originId, taskId, runId, sourceChannel: event.sourceChannel === 'telegram' ? 'telegram' : 'web',
        externalMessageId: event.dedupeKey, kind: 'user_message', content: prompt,
        steerConsumedByRunId: null, metadata: { inboxId: event.id, taskOrigin: true }, createdAt: now,
      });
      return created;
    });
    if (task.activeRunId === runId && task.status === 'queued') {
      this.sse.broadcast({ type: 'timeline_updated', eventId: originId, taskId });
      await this.launch(task, runId);
    }
  }

  async recover(run: Run): Promise<void> {
    const task = run.taskId ? this.tasks.getTask(run.taskId) : null;
    if (task?.status !== 'queued' || task.activeRunId !== run.id) {
      this.tasks.markRunFailed(run.id, 'Inbox message run is no longer the active queued run.');
      return;
    }
    await this.launch(task, run.id);
  }

  private async launch(task: Task, runId: string): Promise<void> {
    this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'queued' });
    await this.runs.startRun(task, runId, undefined, undefined, 'human', { durableQueue: true });
  }
}
