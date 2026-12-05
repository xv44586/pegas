import type { Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { loadExternalMcpRegistry } from './external-mcp-registry.js';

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

const setupKey = (taskId: string) => `cua.setup.pending.${taskId}`;
type SetupReceipt = { runId: string; profile: string; bundleId: string };

export function readCuaSetup(ops: OpsRepository, homeDir: string, task: Task) {
  if (!task.activeRunId) return;
  const setup = ops.getKv<SetupReceipt>(setupKey(task.id));
  if (setup?.runId !== task.activeRunId || setup.profile !== task.workerProfile) return;
  const registry = loadExternalMcpRegistry(homeDir);
  const cua = registry.servers.get('pegas-cua');
  if (cua?.transport.kind === 'cua' && registry.profiles.get(setup.profile)?.has(cua.id)
      && cua.transport.config.apps.includes(setup.bundleId)) return { runId: setup.runId };
}

export function recordCuaSetup(
  { tasks, ops, sse }: { tasks: TaskRepository; ops: OpsRepository; sse: SseHub },
  taskId: string, runId: string, profile: string, bundleId: string | null,
): void {
  const key = setupKey(taskId);
  const changed = ops.inTransaction(() => {
    const task = tasks.getTask(taskId);
    const run = tasks.getRun(runId);
    if (task?.activeRunId !== runId || task.status !== 'running' || task.workerProfile !== profile
        || run?.taskId !== taskId || run.status !== 'running') return false;
    const previous = ops.getKv<SetupReceipt>(key);
    if (bundleId === null) {
      if (previous?.runId !== runId) return false;
      ops.deleteKv(key);
    } else {
      if (previous?.runId === runId && previous.profile === profile && previous.bundleId === bundleId) return false;
      ops.setKv(key, { runId, profile, bundleId } satisfies SetupReceipt);
    }
    return true;
  });
  if (changed) sse.broadcast({ type: 'timeline_updated', eventId: `cua-setup:${runId}`, taskId });
}
