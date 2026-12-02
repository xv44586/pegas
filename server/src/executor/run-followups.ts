import { randomUUID } from 'node:crypto';
import type { Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { RunOptions } from './run-manager-helpers.js';

export interface FollowUpRunDeps {
  tasks: TaskRepository;
  ops: OpsRepository;
  sse: SseHub;
  cancelTask: (taskId: string, terminalStatus?: 'cancelled' | 'superseded') => Promise<void>;
  startRun: (task: Task, runId: string, instruction?: string, attachments?: undefined, priority?: 'human', runOpts?: RunOptions) => Promise<void>;
}

export async function supersedeAndRerunTask(
  deps: FollowUpRunDeps,
  taskId: string,
  instruction: string,
  followUpEventIds: string[] = [],
): Promise<{ task: Task; runId: string } | null> {
  const current = deps.tasks.getTask(taskId);
  if (!current) return null;
  const prevRunId = current.activeRunId;
  if (current.status === 'running') {
    await deps.cancelTask(taskId, 'superseded');
  }
  const nextRunId = `run-${randomUUID().slice(0, 8)}`;
  deps.tasks.incrementReopened(taskId, nextRunId);
  const reopened = deps.tasks.getTask(taskId);
  if (!reopened) return null;
  deps.sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
  deps.sse.broadcast({ type: 'timeline_updated', eventId: `followup-supersede:${nextRunId}`, taskId });
  void deps.startRun(reopened, nextRunId, instruction, undefined, 'human', {
    parentRunId: prevRunId,
    triggerKind: 'rework_child',
    triggerInstruction: instruction,
    consumedFollowUpEventIds: followUpEventIds,
  });
  return { task: reopened, runId: nextRunId };
}

export function drainQueuedFollowUps(deps: FollowUpRunDeps, taskId: string, finishedRunId: string): void {
  const pending = deps.tasks.listPendingFollowUps(taskId);
  if (pending.length === 0) return;
  const latest = deps.tasks.getTask(taskId);
  if (!latest || latest.status !== 'completed') return;
  const combined = pending
    .map((ev) => {
      const meta = ev.metadata as { followUpInstruction?: string };
      return typeof meta.followUpInstruction === 'string' && meta.followUpInstruction.trim()
        ? meta.followUpInstruction.trim()
        : ev.content.trim();
    })
    .filter(Boolean)
    .join('\n\n');
  if (!combined) return;
  const nextRunId = `run-${randomUUID().slice(0, 8)}`;
  deps.tasks.incrementReopened(taskId, nextRunId);
  const reopened = deps.tasks.getTask(taskId);
  if (!reopened) return;
  const eventIds = pending.map((ev) => ev.id);
  deps.ops.appendAudit({
    taskId,
    runId: finishedRunId,
    entryType: 'followup_auto_reopen',
    summary: `Auto-started next run ${nextRunId} from ${pending.length} queued follow-up(s)`,
    detail: { nextRunId, eventIds },
  });
  deps.sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
  deps.sse.broadcast({ type: 'timeline_updated', eventId: `followup-reopen:${nextRunId}`, taskId });
  void deps.startRun(reopened, nextRunId, combined, undefined, 'human', {
    parentRunId: finishedRunId,
    triggerKind: 'rework_child',
    triggerInstruction: combined,
    consumedFollowUpEventIds: eventIds,
  });
}
