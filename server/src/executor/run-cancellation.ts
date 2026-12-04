import type { SseHub } from '../api/sse-hub.js';
import { HttpError, WorkerStopUnconfirmedError } from '../domain/errors.js';
import { flagReplacedSteering } from '../domain/steering-evidence.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { ExecutorHandle } from './adapter.js';
import { recordRunCancellation } from './run-manager-helpers.js';
import type { WorkerSlotScheduler } from './slot-scheduler.js';

export interface RunCancelOptions {
  expectedRunId?: string | null;
  skipTaskStatusUpdate?: boolean;
  requireWaitingContinuation?: boolean;
  requireClarification?: boolean;
}

interface CancellationDeps {
  tasks: TaskRepository;
  ops: OpsRepository;
  sse: SseHub;
  alwaysOn?: AlwaysOnRepository;
  watchdog?: TaskWatchdog;
  routingV3?: boolean;
  slots: WorkerSlotScheduler;
  activeRunIds: Map<string, string>;
  activeHandles: Map<string, ExecutorHandle>;
  cancelledRuns: Set<string>;
  stop: (handle: ExecutorHandle, runId: string | null) => Promise<void>;
  holds: (runId: string) => boolean;
  waitForLaunch?: (runId: string) => Promise<void> | undefined;
}

export async function cancelWorkerRun(deps: CancellationDeps, taskId: string, finalRunStatus: 'cancelled' | 'superseded', opts?: RunCancelOptions) {
  const { tasks, ops, sse, slots, activeRunIds, activeHandles, cancelledRuns } = deps;
  const task = tasks.getTask(taskId);
  if (opts?.requireClarification && (task?.status !== 'clarifying' || task.activeRunId !== opts.expectedRunId)) {
    throw new HttpError(409, 'worker_clarification_closed', '这项澄清已处理或已失效，请查看事项当前状态。');
  }
  if (opts?.requireWaitingContinuation && (task?.status !== 'waiting_continue' || task.activeRunId !== opts.expectedRunId)) {
    throw new HttpError(409, 'budget_decision_changed', '事项已离开此预算暂停轮次，请刷新后查看。');
  }
  const liveRunId = activeRunIds.get(taskId) ?? slots.getActiveRunId(taskId);
  if (!task || task.status === 'completed') return;
  const terminal = task.status === 'failed' || task.status === 'cancelled';
  if (terminal && !liveRunId) return;
  const activeRunId = opts?.expectedRunId !== undefined ? opts.expectedRunId : terminal ? liveRunId! : task.activeRunId;
  if (liveRunId && deps.holds(liveRunId)) return;
  const canCancelHandle = opts?.expectedRunId === undefined || liveRunId === activeRunId;
  slots.cancelQueued(taskId, opts?.expectedRunId);
  if (liveRunId && canCancelHandle) cancelledRuns.add(liveRunId);
  if (liveRunId && canCancelHandle && deps.waitForLaunch && !activeHandles.has(taskId)) await deps.waitForLaunch(liveRunId);
  const handle = activeHandles.get(taskId);
  const confirmStop = canCancelHandle && handle?.requiresStopConfirmation;
  const wasClarifying = task.status === 'clarifying' && task.activeRunId === activeRunId;
  const cancellation = { tasks, ops, taskId, runId: activeRunId, status: finalRunStatus,
    keepTaskStatus: Boolean(terminal || opts?.skipTaskStatusUpdate || activeRunId !== task.activeRunId), decisions: wasClarifying ? deps.alwaysOn : undefined };
  const cancelledWhileParked = wasClarifying && recordRunCancellation(cancellation);
  if (confirmStop) await deps.stop(handle, liveRunId).catch(() => { throw new WorkerStopUnconfirmedError(); });
  if (liveRunId && deps.holds(liveRunId)) return;
  const { cancelled, replaced } = ops.inTransaction(() => {
    const cancelled = wasClarifying ? cancelledWhileParked : recordRunCancellation(cancellation);
    const replaced = deps.routingV3 && finalRunStatus === 'superseded' && activeRunId
      ? flagReplacedSteering(tasks, { taskId, runId: activeRunId }) : [];
    return { cancelled, replaced };
  });
  if (cancelled) sse.broadcast({ type: 'task_updated', taskId, status: 'cancelled' });
  for (const eventId of replaced) sse.broadcast({ type: 'timeline_updated', eventId, taskId });
  if (handle && canCancelHandle) {
    if (!confirmStop) await deps.stop(handle, liveRunId).catch(() => console.warn('Could not confirm the cancelled Worker stopped.'));
    if (activeHandles.get(taskId) === handle) activeHandles.delete(taskId);
  }
  if (liveRunId && canCancelHandle && !deps.holds(liveRunId)) slots.release(taskId, liveRunId);
  deps.watchdog?.recordRunEnded(taskId, activeRunId ?? undefined);
}

export async function cancelWorkersForShutdown(
  { slots, activeHandles, activeRunIds, cancelledRuns }: Pick<CancellationDeps, 'slots' | 'activeHandles' | 'activeRunIds' | 'cancelledRuns'>,
  timeoutMs: number,
): Promise<number> {
  slots.stop();
  const entries = [...activeHandles.entries()];
  for (const [taskId, runId] of activeRunIds.entries()) {
    cancelledRuns.add(runId);
    slots.release(taskId, runId);
  }
  activeHandles.clear();
  activeRunIds.clear();
  if (entries.length > 0) {
    const cancels = Promise.allSettled(entries.map(([taskId, handle]) => handle.cancel()
      .catch((error: unknown) => console.warn(`[pegas-v2] shutdown cancel failed (${taskId}):`, error))));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([cancels, new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, timeoutMs)); timer.unref?.(); })]);
    if (timer) clearTimeout(timer);
  }
  return Math.max(1, entries.length);
}
