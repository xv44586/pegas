import { randomUUID } from 'node:crypto';
import type { Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { LocalBridgeServer } from '../bridge/local-bridge.js';
import type { PegasConfig } from '../config.js';
import { queuedAppendsForTurn, sanitizeSteerText } from '../domain/steering-evidence.js';
import { bindRunWorkspacePolicy, type ApprovalPolicy } from '../domain/workspace-policy.js';
import { SessionPrivacyRedactor } from '../llm/privacy-redact.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { UploadedAttachment } from '../api/upload-and-telegram.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { recoverRoutedRun, routedFollowUpKey, routedRunPrefix, type RoutedFollowUps } from '../scheduler/routed-message-runs.js';
import { SteerUnavailableError, type ExecutorHandle } from './adapter.js';
import type { RunOptions } from './run-manager-helpers.js';

export async function forwardLiveInstruction(
  handle: ExecutorHandle | undefined,
  bridge: LocalBridgeServer | undefined,
  taskId: string,
  instruction: string,
  eventId?: string,
): Promise<boolean> {
  const outboundInstruction = eventId ? sanitizeSteerText(instruction) : new SessionPrivacyRedactor().redact(instruction);
  bridge?.enqueueSteer(taskId, outboundInstruction);
  if (!handle) return false;
  try {
    await handle.steer(outboundInstruction, eventId);
  } catch (error) {
    if (error instanceof SteerUnavailableError) return false;
    throw error;
  }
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
  config: PegasConfig;
  cancelTask: (
    taskId: string,
    terminalStatus?: 'cancelled' | 'superseded',
    opts?: { expectedRunId?: string | null; skipTaskStatusUpdate?: boolean },
  ) => Promise<void>;
  requireUnaccepted?: boolean;
  readPolicy?: () => ApprovalPolicy;
  startRun: (
    task: Task,
    runId: string,
    instruction?: string,
    attachments?: UploadedAttachment[],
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
  attachments?: UploadedAttachment[],
): Promise<{ task: Task; runId: string } | null> {
  const nextRunId = `run-${randomUUID().slice(0, 8)}`;
  const { prevTask, nextTask } = deps.ops.inTransaction(() => {
    const claim = deps.tasks.claimTaskReopen(taskId, nextRunId, { expectedActiveRunId, requireUnaccepted: deps.requireUnaccepted });
    if (deps.requireUnaccepted) bindRunWorkspacePolicy(deps.ops, nextRunId, deps.readPolicy?.() ?? 'ask',
      ...followUpEventIds.map(id => deps.tasks.getTimelineEventById(id)?.metadata.workspacePolicy));
    return claim;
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
  const queued = deps.ops.inTransaction(() => queueFollowUpRun(deps, taskId, finishedRunId));
  if (!queued) return;
  const { task, eventIds, runId, instruction, attachments } = queued;
  deps.sse.broadcast({ type: 'task_updated', taskId, status: task.status });
  for (const eventId of eventIds) deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId });
  if (deps.requireUnaccepted) {
    const run = deps.tasks.getRun(runId)!;
    void recoverRoutedRun(deps.config, deps.tasks, { startRun: deps.startRun, cancel: deps.cancelTask }, run, deps.ops);
    return;
  }
  void deps.startRun(task, runId, instruction, attachments.length > 0 ? attachments : undefined, 'human', {
    parentRunId: finishedRunId, triggerKind: 'rework_child', triggerInstruction: instruction, consumedFollowUpEventIds: eventIds,
  });
}

function queueFollowUpRun(deps: FollowUpRunDeps, taskId: string, finishedRunId: string) {
  const latest = deps.tasks.getTask(taskId);
  if (!latest || latest.status !== 'completed' || latest.activeRunId !== finishedRunId || (deps.requireUnaccepted && latest.mergedAt)) return;
  const pending = deps.requireUnaccepted
    ? queuedAppendsForTurn(deps.tasks, { taskId, runId: finishedRunId })
    : deps.tasks.listPendingFollowUps(taskId, true);
  if (pending.length === 0) return;
  const combined = pending
    .map((ev) => {
      const meta = ev.metadata as { followUpInstruction?: string };
      return typeof meta.followUpInstruction === 'string' && meta.followUpInstruction.trim()
        ? meta.followUpInstruction.trim()
        : ev.content.trim();
    })
    .filter(Boolean)
    .join('\n\n');

  const collectedAttachments: UploadedAttachment[] = [];
  const seenAtt = new Set<string>();
  for (const ev of pending) {
    const meta = ev.metadata as { attachments?: UploadedAttachment[] };
    if (!Array.isArray(meta.attachments)) continue;
    for (const att of meta.attachments) {
      if (!att || !att.path || seenAtt.has(att.path)) continue;
      seenAtt.add(att.path);
      collectedAttachments.push(att);
    }
  }

  if (!combined && collectedAttachments.length === 0) return;
  const effectiveInstr = combined || `已追加 ${collectedAttachments.length} 个附件，请继续处理。`;
  const runId = deps.requireUnaccepted ? `${routedRunPrefix}${randomUUID()}` : `run-${randomUUID().slice(0, 8)}`;
  const eventIds = pending.map((ev) => ev.id);
  const { nextTask } = deps.tasks.claimTaskReopen(taskId, runId, {
    expectedActiveRunId: finishedRunId, requireUnaccepted: deps.requireUnaccepted, targetStatus: deps.requireUnaccepted ? 'queued' : 'running',
  });
  if (deps.requireUnaccepted) {
    deps.tasks.writeAheadQueuedRun(nextTask, runId, { parentRunId: finishedRunId, triggerKind: 'rework_child', triggerInstruction: effectiveInstr });
    bindRunWorkspacePolicy(deps.ops, runId, deps.readPolicy?.() ?? 'ask', ...pending.map(ev => ev.metadata.workspacePolicy));
    deps.tasks.markFollowUpsConsumed(eventIds, runId);
    deps.ops.setKv(routedFollowUpKey(runId), { originalRunId: runId, eventIds } satisfies RoutedFollowUps);
  }
  deps.ops.appendAudit({
    taskId,
    runId: finishedRunId,
    entryType: 'followup_auto_reopen',
    summary: `Queued next run ${runId} from ${pending.length} follow-up(s)`,
    detail: { nextRunId: runId, eventIds, attachmentCount: collectedAttachments.length },
  });
  return { task: nextTask, eventIds, runId, instruction: effectiveInstr, attachments: collectedAttachments };
}
