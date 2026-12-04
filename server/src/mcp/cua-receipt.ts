import type { OpsRepository } from '../storage/repositories/ops-repo.js';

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
