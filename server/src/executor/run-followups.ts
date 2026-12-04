import { randomUUID } from 'node:crypto';
import type { Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { LocalBridgeServer } from '../bridge/local-bridge.js';
import { SessionPrivacyRedactor } from '../llm/privacy-redact.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { AssembledContext, ExecutorHandle } from './adapter.js';
import type { RunOptions } from './run-manager-helpers.js';

export async function forwardLiveInstruction(
  handle: ExecutorHandle | undefined,
  bridge: LocalBridgeServer | undefined,
  taskId: string,
  instruction: string,
): Promise<boolean> {
  const outboundInstruction = new SessionPrivacyRedactor().redact(instruction);
  bridge?.enqueueSteer(taskId, outboundInstruction);
  if (!handle) return false;
  await handle.steer(outboundInstruction);
  return true;
}

export async function forwardLiveApproval(
  handle: ExecutorHandle | undefined,
  approvalId: string,
  decision: 'approved' | 'rejected',
  note?: string,
): Promise<boolean> {
  if (!handle) return false;
  const outboundNote = note === undefined ? undefined : new SessionPrivacyRedactor().redact(note);
  await handle.resolveApproval(approvalId, decision, outboundNote);
  return true;
}

export interface FollowUpRunDeps {
  tasks: TaskRepository;
  ops: OpsRepository;
  sse: SseHub;
  cancelTask: (
    taskId: string,
    terminalStatus?: 'cancelled' | 'superseded',
    opts?: { expectedRunId?: string | null; skipTaskStatusUpdate?: boolean },
  ) => Promise<void>;
  requireUnaccepted?: boolean;
  startRun: (
    task: Task,
    runId: string,
    instruction?: string,
    attachments?: AssembledContext['attachments'],
    priority?: 'human',
    runOpts?: RunOptions,
  ) => Promise<void>;
}

export async function supersedeAndRerunTask(
  deps: FollowUpRunDeps,
  taskId: string,
  instruction: string,
  followUpEventIds: string[] = [],
  expectedActiveRunId?: string | null,
  attachments?: AssembledContext['attachments'],
): Promise<{ task: Task; runId: string } | null> {
  const nextRunId = `run-${randomUUID().slice(0, 8)}`;
  const { prevTask, nextTask } = deps.tasks.claimTaskReopen(taskId, nextRunId, {
    expectedActiveRunId, requireUnaccepted: deps.requireUnaccepted,
  });
  const prevRunId = prevTask.activeRunId;
  if (prevTask.status === 'running' || prevTask.status === 'queued') {
    await deps.cancelTask(taskId, 'superseded', {
      expectedRunId: prevRunId,
      skipTaskStatusUpdate: true,
    });
    if (!deps.tasks.updateTaskStatusIfActiveRun(taskId, 'running', nextRunId)) {
      return null;
    }
  }
  const reopened = deps.tasks.getTask(taskId) ?? nextTask;
  if (reopened.activeRunId !== nextRunId) return null;
  deps.sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
  deps.sse.broadcast({ type: 'timeline_updated', eventId: `followup-supersede:${nextRunId}`, taskId });
  void deps.startRun(
    reopened,
    nextRunId,
    instruction,
    attachments && attachments.length > 0 ? attachments : undefined,
    'human',
    {
      parentRunId: prevRunId,
      triggerKind: 'rework_child',
      triggerInstruction: instruction,
      consumedFollowUpEventIds: followUpEventIds,
    },
  );
  return { task: reopened, runId: nextRunId };
}

export function drainQueuedFollowUps(deps: FollowUpRunDeps, taskId: string, finishedRunId: string): void {
  const pending = deps.tasks.listPendingFollowUps(taskId, true);
  if (pending.length === 0) return;
  const latest = deps.tasks.getTask(taskId);
  if (!latest || latest.status !== 'completed' || (deps.requireUnaccepted && latest.mergedAt)) return;
  const combined = pending
    .map((ev) => {
      const meta = ev.metadata as { followUpInstruction?: string };
      return typeof meta.followUpInstruction === 'string' && meta.followUpInstruction.trim()
        ? meta.followUpInstruction.trim()
        : ev.content.trim();
    })
    .filter(Boolean)
    .join('\n\n');

  const collectedAttachments: NonNullable<AssembledContext['attachments']> = [];
  const seenAtt = new Set<string>();
  for (const ev of pending) {
    const meta = ev.metadata as { attachments?: AssembledContext['attachments'] };
    if (!Array.isArray(meta.attachments)) continue;
    for (const att of meta.attachments) {
      if (!att || !att.path || seenAtt.has(att.path)) continue;
      seenAtt.add(att.path);
      collectedAttachments.push(att);
    }
  }

  if (!combined && collectedAttachments.length === 0) return;
  const effectiveInstr = combined || `已追加 ${collectedAttachments.length} 个附件，请继续处理。`;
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
    detail: { nextRunId, eventIds, attachmentCount: collectedAttachments.length },
  });
  deps.sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
  deps.sse.broadcast({ type: 'timeline_updated', eventId: `followup-reopen:${nextRunId}`, taskId });
  void deps.startRun(
    reopened,
    nextRunId,
    effectiveInstr,
    collectedAttachments.length > 0 ? collectedAttachments : undefined,
    'human',
    {
      parentRunId: finishedRunId,
      triggerKind: 'rework_child',
      triggerInstruction: effectiveInstr,
      consumedFollowUpEventIds: eventIds,
    },
  );
}
