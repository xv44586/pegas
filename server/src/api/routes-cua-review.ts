import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '../domain/errors.js';
import { cuaActionKey, readCuaAction } from '../mcp/cua-receipt.js';
import { cuaRunStillOwned } from '../mcp/cua-service.js';
import { externalWriteReviewKey, externalWriteTicketKey, type ExternalWriteReview, type ExternalWriteTicket } from '../mcp/external-write-approval.js';
import { processGroupExists } from '../executor/process-group.js';
import { decodeRouteParam } from './http-utils.js';
import type { ServerDeps } from './server.js';

export async function handleCuaReview(req: IncomingMessage, res: ServerResponse, path: string, deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>): Promise<boolean> {
  const review = /^\/v1\/tasks\/([^/]+)\/(cua-reviewed|mcp-write-reviewed)$/.exec(path);
  if (req.method !== 'POST' || !review?.[1] || !deps.config.piRpcBinary || !deps.ops) return false;
  const taskId = decodeRouteParam(review[1], 'taskId');
  const externalWrite = review[2] === 'mcp-write-reviewed';
  const { runId } = (await readJson(req) ?? {}) as { runId?: unknown };
  if (typeof runId !== 'string' || !runId) throw new HttpError(400, 'validation_error', '需要核对的运行 ID。');
  const ops = deps.ops;
  const updatedStatus = ops.inTransaction(() => {
    const task = deps.tasks.getTask(taskId);
    const run = deps.tasks.getRun(runId);
    if (!task || run?.taskId !== taskId) throw new HttpError(404, 'not_found', '未找到需要核对的运行。');
    const current = externalWrite ? ops.getKv<ExternalWriteReview>(externalWriteReviewKey(taskId)) : readCuaAction(ops, taskId);
    if (!current || current.runId !== runId) throw new HttpError(409, 'run_changed', '待核对的操作已变化，请刷新事项。');
    if ('state' in current && current.state === 'reviewed') return;
    const stop = deps.emergencyStop?.status().phase;
    const processAlive = externalWrite && process.platform !== 'win32' && run.pgid && run.pgid > 1 && processGroupExists(run.pgid);
    if (task.status === 'running' || task.status === 'queued' || run.status === 'running' || run.status === 'queued'
        || stop === 'stopping' || stop === 'stop_failed' || processAlive
        || (externalWrite ? deps.runManager?.hasActiveHandle(taskId) : cuaRunStillOwned(ops, runId))) {
      throw new HttpError(409, externalWrite ? 'external_write_review_busy' : 'cua_review_busy', '请在执行端确认停止后再核对。');
    }
    if (externalWrite) {
      const ticket = ops.getKv<ExternalWriteTicket>(externalWriteTicketKey(runId));
      if (ticket?.state !== 'unknown' && ticket?.state !== 'claimed') throw new HttpError(409, 'run_changed', '当前操作无需核对。');
      ops.setKv(externalWriteTicketKey(runId), { ...ticket, state: 'unknown' });
      ops.deleteKv(externalWriteReviewKey(taskId));
    } else ops.setKv(cuaActionKey(taskId), { ...current, state: 'reviewed' });
    ops.appendAudit({ taskId, runId, entryType: externalWrite ? 'mcp_write_review' : 'cua_review',
      summary: externalWrite ? '用户确认已核对外部工具操作' : '用户确认已核对计算器操作', detail: {} });
    return task.status;
  });
  if (updatedStatus) deps.sse.broadcast({ type: 'task_updated', taskId, status: updatedStatus });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
  return true;
}
