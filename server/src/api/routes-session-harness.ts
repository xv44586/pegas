import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { compactSession, diagnosticTrace } from './session-context.js';
import { planDigest, planKey } from '../domain/session-harness.js';
import { HttpError } from '../domain/errors.js';
import { rememberQueuedStart, recoverQueuedStart } from '../scheduler/queued-start.js';
import type { ServerDeps } from './server.js';
import { decodeRouteParam } from './http-utils.js';

export function implementPlan(deps: ServerDeps, taskId: string, runId: string, digest: unknown) {
  const { ops, runManager, tasks } = deps;
  if (!ops || !runManager || deps.emergencyStop?.paused) throw new HttpError(409, 'unavailable', '目前无法启动实施。');
  const receiptKey = 'harness.implementation.' + runId;
  const result = ops.inTransaction(() => {
    const task = tasks.getTask(taskId);
    const delivery = tasks.getTimelineEventById('delivery:' + runId);
    if (!task || delivery?.taskId !== task.id || typeof digest !== 'string' || delivery.metadata.planDigest !== digest
      || planDigest(delivery.content) !== digest) throw new HttpError(409, 'plan_changed', '方案内容已变化。');
    const prior = ops.getKv<string>(receiptKey);
    if (prior) return { runId: prior, fresh: false };
    const gate = ops.getKv<boolean>(planKey(taskId));
    if (!gate || tasks.getSuccessfulDeliveryRunId(task) !== runId || task.mergedAt) throw new HttpError(409, 'stale_plan', '请重新打开当前待执行方案。');
    const policy = deps.settings?.getStored().approvalPolicy ?? 'ask';
    if (policy === 'read_only') throw new HttpError(403, 'read_only', '当前权限只允许只读操作。');
    const nextId = 'run-' + randomUUID();
    const next = tasks.claimTaskReopen(taskId, nextId, { expectedActiveRunId: runId, requireUnaccepted: true, targetStatus: 'queued' }).nextTask;
    const instruction = '按已确认的方案执行：\n' + delivery.content;
    rememberQueuedStart(ops, tasks, next, nextId, { instruction, priority: 'human',
      options: { triggerKind: 'rework_child', parentRunId: runId, triggerInstruction: instruction } }, policy);
    ops.deleteKv(planKey(taskId));
    ops.setKv(receiptKey, nextId);
    tasks.insertTimelineEvent({ id: 'implement:' + runId, taskId, runId: nextId, turnId: nextId, sourceChannel: 'web',
      kind: 'user_message', content: '按此方案执行', metadata: { planRunId: runId, planDigest: digest }, externalMessageId: null, steerConsumedByRunId: null, createdAt: new Date().toISOString() });
    return { runId: nextId, fresh: true };
  });
  if (result.fresh) {
    deps.sse.broadcast({ type: 'task_updated', taskId, status: 'queued' });
    void recoverQueuedStart(deps.config, ops, tasks, runManager, tasks.getRun(result.runId)!).catch(() => {
      tasks.markRunFailed(result.runId, '实施未能启动，请查看该轮记录。');
      deps.sse.broadcast({ type: 'task_updated', taskId, status: 'failed' });
    });
  }
  return { runId: result.runId };
}

export async function handleSessionHarness(req: IncomingMessage, res: ServerResponse, path: string, deps: ServerDeps, readJson: (req: IncomingMessage) => Promise<unknown>) {
  const match = /^\/v1\/tasks\/([^/]+)\/runs\/([^/]+)\/(compact|trace|implement)$/.exec(path);
  if (!deps.config.piRpcBinary || !match || req.method !== (match[3] === 'trace' ? 'GET' : 'POST')) return false;
  const task = decodeRouteParam(match[1]!, 'taskId');
  const run = decodeRouteParam(match[2]!, 'runId');
  const body = match[3] === 'implement' ? await readJson(req) as { digest?: unknown } : {};
  const result = match[3] === 'compact' ? await compactSession(deps, task, run)
    : match[3] === 'trace' ? diagnosticTrace(deps, task, run) : implementPlan(deps, task, run, body?.digest);
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(result));
  return true;
}

export function planTrace(text: string) {
  return { stage: 'manual', decision: null, finalAction: 'create_task', systemPrompt: '', userPrompt: text, rawResponse: '', overriddenBy: 'plan_mode' } as const;
}
export function validatePlanRequest(body: { planMode?: unknown; taskId?: string | null; replyToTaskId?: string | null }, candidate: boolean, sourceChannel: string, ops: boolean, command: boolean) {
  if (body.planMode !== undefined && (body.planMode !== true || !candidate || sourceChannel !== 'web' || !ops || command || body.taskId || body.replyToTaskId)) {
    throw new HttpError(400, 'invalid_plan', '请在主对话中为新事项创建方案。');
  }
}
