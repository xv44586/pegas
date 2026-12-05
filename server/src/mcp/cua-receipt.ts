import type { SseHub } from '../api/sse-hub.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

export const cuaReviewMessage = '计算器操作结果待核对。请先查看原计算器窗口的当前结果，再决定是否重试。';

interface CuaAction {
  runId: string;
  pid: number;
  windowId: number;
  state?: 'acknowledged' | 'reviewed';
}

export const cuaActionKey = (taskId: string) => `cua.action.pending.${taskId}`;

export function readCuaAction(ops: OpsRepository, taskId: string) {
  return ops.getKv<CuaAction>(cuaActionKey(taskId));
}

export function pendingCuaAction(ops: OpsRepository, taskId: string) {
  const action = readCuaAction(ops, taskId);
  return action?.state === 'reviewed' ? null : action;
}

export function cuaNeedsReview(ops: OpsRepository, taskId: string, runId: string) {
  return pendingCuaAction(ops, taskId)?.runId === runId;
}

const setupEventId = (runId: string) => `cua-setup:${runId}`;

export function readCuaSetupRequired(tasks: TaskRepository, taskId: string, runId: string) {
  const event = tasks.getTimelineEventById(setupEventId(runId));
  return event?.taskId === taskId && event.runId === runId && event.kind === 'task_card'
    && event.metadata.cuaSetupRequired === true;
}

export function recordCuaSetup(
  { tasks, ops, sse }: { tasks: TaskRepository; ops: OpsRepository; sse: SseHub },
  taskId: string, runId: string, required: boolean,
): void {
  const eventId = setupEventId(runId);
  const changed = ops.inTransaction(() => {
    const task = tasks.getTask(taskId);
    const run = tasks.getRun(runId);
    if (task?.activeRunId !== runId || task.status !== 'running' || run?.taskId !== taskId || run.status !== 'running') return false;
    const previous = tasks.getTimelineEventById(eventId);
    if (previous) {
      if (previous.kind !== 'task_card' || previous.taskId !== taskId || previous.runId !== runId
        || previous.metadata.cuaSetupRequired === required) return false;
      return Boolean(tasks.updateTimelineEventMetadata(eventId, { cuaSetupRequired: required }));
    }
    return required && tasks.insertTimelineEvent({
      id: eventId, taskId, runId, kind: 'task_card', sourceChannel: 'web', externalMessageId: null,
      steerConsumedByRunId: null, createdAt: new Date().toISOString(), content: '桌面操控需要检查 CuaDriver 的辅助功能权限。',
      metadata: { cuaSetupRequired: true },
    });
  });
  if (changed) sse.broadcast({ type: 'timeline_updated', eventId, taskId });
}
