import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '../domain/errors.js';
import { cuaActionKey, readCuaAction } from '../mcp/cua-receipt.js';
import { cuaRunStillOwned } from '../mcp/cua-service.js';
import { decodeRouteParam } from './http-utils.js';
import type { ServerDeps } from './server.js';

export async function handleCuaReview(req: IncomingMessage, res: ServerResponse, path: string, deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>): Promise<boolean> {
  const cuaReview = /^\/v1\/tasks\/([^/]+)\/cua-reviewed$/.exec(path);
  if (req.method !== 'POST' || !cuaReview?.[1] || !deps.config.piRpcBinary || !deps.ops) return false;
  const taskId = decodeRouteParam(cuaReview[1], 'taskId');
  const { runId } = (await readJson(req) ?? {}) as { runId?: unknown };
  if (typeof runId !== 'string' || !runId) throw new HttpError(400, 'validation_error', '需要核对的运行 ID。');
  const ops = deps.ops;
  const updatedStatus = ops.inTransaction(() => {
    const task = deps.tasks.getTask(taskId);
    const run = deps.tasks.getRun(runId);
    if (!task || run?.taskId !== taskId) throw new HttpError(404, 'not_found', '未找到需要核对的运行。');
    const current = readCuaAction(ops, taskId);
    if (!current || current.runId !== runId) throw new HttpError(409, 'run_changed', '待核对的操作已变化，请刷新事项。');
    if (current.state === 'reviewed') return;
    const stop = deps.emergencyStop?.status().phase;
    if (task.status === 'running' || task.status === 'queued' || run.status === 'running' || run.status === 'queued'
        || stop === 'stopping' || stop === 'stop_failed' || cuaRunStillOwned(ops, runId)) {
      throw new HttpError(409, 'cua_review_busy', '请在执行端确认停止后再核对。');
    }
    ops.setKv(cuaActionKey(taskId), { ...current, state: 'reviewed' });
    ops.appendAudit({ taskId, runId, entryType: 'cua_review', summary: '用户确认已核对计算器操作', detail: {} });
    return task.status;
  });
  if (updatedStatus) deps.sse.broadcast({ type: 'task_updated', taskId, status: updatedStatus });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
  return true;
}
