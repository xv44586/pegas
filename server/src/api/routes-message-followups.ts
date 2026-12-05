import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { Task } from '@pegas/contracts';
import { canNotifyTelegramTask, telegramAccountForMessage } from '../channels/telegram/account.js';
import { resolveUploadedAttachments, type UploadedAttachment } from './upload-and-telegram.js';
import type { RouterTrace } from '../domain/router-service.js';
import { HttpError } from '../domain/errors.js';
import { SessionPrivacyRedactor } from '../llm/privacy-redact.js';
import { attachmentFormat } from '../domain/uploaded-attachments.js';
import { carryQueuedSteering, queuedAppendsForTurn, sanitizeSteerText, steerDigest } from '../domain/steering-evidence.js';
import { restrictWorkspacePolicy, runWorkspacePolicy } from '../domain/workspace-policy.js';
import { runInputKey, type RunInput } from '../scheduler/approval-resume.js';
import { rememberQueuedStart, recoverQueuedStart } from '../scheduler/queued-start.js';
import { queueRoutedFollowUpRetry, recoverRoutedRun, routedFollowUpKey, routedRunPrefix } from '../scheduler/routed-message-runs.js';
import type { ServerDeps } from './server.js';

export interface TaskReopenInput {
  instruction?: string;
  executorId?: string;
  expectedFailedRunId?: string;
  requireRoutedReplay?: boolean;
  expectedRunId?: string | null;
  mode?: 'retry_sibling' | 'rework_child';
  baseRunId?: string;
}

export function v3ReopenTrigger(body: TaskReopenInput): NonNullable<TaskReopenInput['mode']> {
  if (!body || typeof body !== 'object' || (body.instruction !== undefined && typeof body.instruction !== 'string')
      || (body.mode !== undefined && body.mode !== 'retry_sibling' && body.mode !== 'rework_child')) {
    throw new HttpError(400, 'invalid_reopen', '请选择重试或补充指令后继续。');
  }
  const hasInstruction = Boolean(body.instruction?.trim());
  if (!hasInstruction && body.mode === 'rework_child') {
    throw new HttpError(400, 'invalid_reopen', '请补充新指令后继续，或重试当前轮次。');
  }
  return body.mode ?? (hasInstruction ? 'rework_child' : 'retry_sibling');
}

const hasImageInput = (input: RunInput | null | undefined) =>
  input?.attachments.some(({ originalName }) => attachmentFormat(originalName) === 'image') === true;

function storedRetryInput(deps: Pick<ServerDeps, 'ops' | 'tasks'>, runId: string): RunInput | null {
  const input = deps.ops?.getKv<RunInput>(runInputKey(runId));
  if (input) {
    const run = deps.tasks.getRun(runId);
    const hasQueuedFollowUp = run?.taskId && queuedAppendsForTurn(deps.tasks, { taskId: run.taskId, runId }).length > 0;
    return hasImageInput(input) || hasQueuedFollowUp ? input : null;
  }
  const origin = deps.tasks.findRunOrigin(runId);
  if (origin?.runId !== runId || origin.taskId !== deps.tasks.getRun(runId)?.taskId) return null;
  const fallback: RunInput = { attachments: (origin.metadata.attachments as UploadedAttachment[] | undefined) ?? [] };
  return hasImageInput(fallback) ? fallback : null;
}

export function canRetryStoredRun(deps: Pick<ServerDeps, 'ops' | 'config' | 'tasks'>, runId: string): boolean {
  return Boolean(deps.config.piRpcBinary && (deps.ops?.getKv(routedFollowUpKey(runId))
    || storedRetryInput(deps, runId)));
}

export function handleStoredRunRetry(deps: ServerDeps, res: ServerResponse, taskId: string, body: TaskReopenInput): boolean {
  const { config, tasks, ops, runManager, sse } = deps;
  if (!config.piRpcBinary || !ops || !body.expectedFailedRunId || body.instruction?.trim() || body.mode === 'rework_child'
    || (body.baseRunId && body.baseRunId !== body.expectedFailedRunId)) return false;
  if (!runManager) throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
  const failedRunId = body.expectedFailedRunId;
  const policy = deps.settings?.getStored().approvalPolicy ?? 'ask';
  const routed = queueRoutedFollowUpRetry({ config, tasks, ops, policy }, taskId, failedRunId, `${routedRunPrefix}${randomUUID()}`, body.executorId);
  const retry = routed ?? ops.inTransaction(() => {
    const input = storedRetryInput(deps, failedRunId);
    if (!input) return null;
    const failed = tasks.getRun(failedRunId);
    if (failed?.taskId !== taskId || failed.status !== 'failed') throw new HttpError(409, 'run_changed', '请刷新后重试当前失败轮次。');
    const attachments = resolveUploadedAttachments(config.inboxFilesDir, input.attachments, ops);
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const { nextTask: task } = tasks.claimTaskReopen(taskId, runId, {
      executorId: body.executorId, expectedActiveRunId: failedRunId, requireFailed: true, requireUnaccepted: true, targetStatus: 'queued',
    });
    const instruction = failed.triggerInstruction ?? undefined;
    ops.setKv(runInputKey(runId), { ...input, attachments } satisfies RunInput);
    rememberQueuedStart(ops, tasks, task, runId, { instruction, attachments, priority: 'human',
      options: { triggerKind: 'retry_sibling', parentRunId: failed.parentRunId, triggerInstruction: instruction } },
    restrictWorkspacePolicy(policy, runWorkspacePolicy(ops, failedRunId)));
    carryQueuedSteering(tasks, { taskId, runId: failedRunId }, runId);
    return { task, run: tasks.getRun(runId)! };
  });
  if (!retry) return false;
  const { task, run } = retry;
  sse.broadcast({ type: 'task_updated', taskId, status: 'queued' });
  if (routed) void recoverRoutedRun(config, tasks, runManager, run, ops);
  else void recoverQueuedStart(config, ops, tasks, runManager, run).catch(() => {
    if (tasks.markRunFailed(run.id, '无法恢复原指令或附件。请检查事项后重试。')) sse.broadcast({ type: 'task_updated', taskId, status: 'failed' });
  });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, task, runId: run.id, parentRunId: run.parentRunId, triggerKind: run.triggerKind }));
  return true;
}

export async function dispatchRoutedSteer(deps: ServerDeps, task: Task, instruction: string, eventId: string): Promise<boolean> {
  deps.tasks.updateTimelineEventMetadata(eventId, { v3SteerDigest: steerDigest(sanitizeSteerText(instruction)) });
  let accepted: boolean;
  try {
    accepted = (await deps.runManager?.steer(task.id, instruction, task.activeRunId, eventId)) ?? false;
  } catch {
    const current = deps.tasks.getTimelineEventById(eventId)?.metadata;
    if (current?.v3SteerStatus === 'applied' || current?.v3SteerStatus === 'requesting') return true;
    if (current?.followUpMode === 'append') return false;
    if (current?.v3SteerStatus === 'dispatching') deps.tasks.updateTimelineEventMetadata(eventId, { v3SteerStatus: 'unknown' });
    deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId: task.id });
    throw new HttpError(409, 'steer_delivery_unknown', '未能确认插话是否送达。请查看事项当前进展再决定是否重发。');
  }
  const current = deps.tasks.getTimelineEventById(eventId)?.metadata;
  if (current?.v3SteerStatus === 'applied' || current?.v3SteerStatus === 'requesting') return true;
  if (current?.followUpMode === 'append') return false;
  if (current?.v3SteerStatus === 'unknown' && accepted) {
    throw new HttpError(409, 'steer_delivery_unknown', '未能确认插话是否送达。请查看事项当前进展再决定是否重发。');
  }
  const latest = deps.tasks.getTask(task.id);
  if (!accepted && (!latest || latest.mergedAt || latest.activeRunId !== task.activeRunId || ['failed', 'cancelled'].includes(latest.status))) {
    deps.tasks.updateTimelineEventMetadata(eventId, { v3SteerStatus: null, followUpStatus: 'cancelled' });
    deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId: task.id });
    throw new HttpError(409, 'route_target_changed', '这件事项已切换执行轮次。请看一下当前状态再发送。');
  }
  deps.tasks.updateTimelineEventMetadata(eventId, accepted
    ? { v3SteerStatus: 'accepted', followUpStatus: 'steered', steered: true }
    : { v3SteerStatus: null, followUpMode: 'append', followUpStatus: 'queued', steered: false });
  if (!accepted && latest?.status === 'completed' && latest.activeRunId) deps.runManager?.drainQueuedFollowUps(latest.id, latest.activeRunId);
  return accepted;
}

export async function handleRunningTaskContinue(params: {
  deps: ServerDeps;
  res: ServerResponse;
  target: Task;
  subAction: string;
  instruction: string;
  finalTrace: RouterTrace;
  attachments?: UploadedAttachment[];
  recordContinue: (derived?: Task, extraMeta?: Record<string, unknown>) => string;
}): Promise<void> {
  const { deps, res, target, subAction, instruction, finalTrace, attachments, recordContinue } = params;

  if (subAction === 'supersede_and_rerun' && deps.runManager) {
    const originEventId = recordContinue(undefined, {
      followUpMode: 'supersede',
      followUpStatus: 'queued',
      followUpInstruction: instruction,
      queuedForAfterRunId: target.activeRunId,
    });
    const rerun = await deps.runManager.supersedeAndRerun(target.id, instruction, [originEventId], target.activeRunId, attachments);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      route: 'task', continued: true, followUpMode: 'supersede',
      task: rerun?.task ?? deps.tasks.getTask(target.id), reply: null, originEventId, routerTrace: finalTrace,
    }));
    return;
  }

  if (subAction === 'append_running') {
    const originEventId = recordContinue(undefined, {
      followUpMode: 'append',
      followUpStatus: 'queued',
      followUpInstruction: instruction,
      queuedForAfterRunId: target.activeRunId,
    });
    deps.sse.broadcast({ type: 'timeline_updated', eventId: originEventId, taskId: target.id });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      route: 'task', continued: true, followUpMode: 'append', queued: true,
      task: deps.tasks.getTask(target.id), reply: null, originEventId, routerTrace: finalTrace,
    }));
    return;
  }

  const candidate = Boolean(deps.config.piRpcBinary);
  const originEventId = recordContinue(undefined, {
    followUpMode: 'steer',
    followUpStatus: candidate ? 'queued' : 'steered',
    ...(candidate ? { v3SteerStatus: 'dispatching' } : {}),
    followUpInstruction: instruction,
    queuedForAfterRunId: target.activeRunId,
  });
  const accepted = candidate ? await dispatchRoutedSteer(deps, target, instruction, originEventId)
    : await deps.runManager?.steer(target.id, instruction);
  deps.sse.broadcast({ type: 'timeline_updated', eventId: originEventId, taskId: target.id });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    route: 'task', continued: true, followUpMode: candidate && !accepted ? 'append' : 'steer',
    ...(candidate ? { queued: !accepted, steerAccepted: accepted } : {}),
    task: deps.tasks.getTask(target.id), reply: null, originEventId, routerTrace: finalTrace,
  }));
}

export function routingTaskAccess(deps: Pick<ServerDeps, 'ops' | 'settings'>, telegramMessageId?: string | null) {
  const account = telegramAccountForMessage(deps.settings?.getTelegramStored(), telegramMessageId);
  return (taskId: string) => telegramMessageId === undefined || !deps.ops || canNotifyTelegramTask(deps.ops, taskId, account ?? '');
}

export function loadMessageRoutingSnapshot(
  deps: Pick<ServerDeps, 'tasks' | 'projects'>,
  explicitTaskIds: Array<string | null | undefined>,
  canViewTask: (taskId: string) => boolean,
) {
  const priorEvents = deps.tasks.listTimelineEvents(14).filter(event => !event.taskId || canViewTask(event.taskId));
  const activeProjects = deps.projects.listActive();
  const taskMap = new Map<string, Task>();
  const activeTasks = deps.tasks.listActiveTasks().filter(task => canViewTask(task.id));
  const activeRank = (status: Task['status']) => status === 'waiting_approval' || status === 'waiting_continue' ? 0 : status === 'running' ? 1 : 2;
  for (const t of activeTasks.sort((a, b) => activeRank(a.status) - activeRank(b.status) || b.updatedAt.localeCompare(a.updatedAt)).slice(0, 8)) taskMap.set(t.id, t);
  for (const id of explicitTaskIds) {
    const explicit = id ? deps.tasks.getTask(id) : null;
    if (explicit && canViewTask(explicit.id)) taskMap.set(explicit.id, explicit);
  }
  for (const t of deps.tasks.listTasks(20)) {
    if (!taskMap.has(t.id) && canViewTask(t.id)) taskMap.set(t.id, t);
  }
  const candidateTasks = Array.from(taskMap.values()).slice(0, 12);
  const redactor = new SessionPrivacyRedactor();
  const taskSummaries: Record<string, string> = {};
  for (const t of candidateTasks) {
    const deliv = [...priorEvents].reverse().find((e) => e.taskId === t.id && e.kind === 'delivery_card');
    if (deliv) taskSummaries[t.id] = redactor.redact(deliv.content).slice(0, 600);
    else {
      const lastRun = deps.tasks.listRunsByTask(t.id)[0];
      if (lastRun?.summary || lastRun?.errorMessage) {
        taskSummaries[t.id] = redactor.redact(lastRun.summary ?? lastRun.errorMessage ?? '').slice(0, 600);
      }
    }
  }
  const recentMsgs = priorEvents.map((e) => {
    const role = e.kind === 'user_message' ? '[用户]' : e.kind === 'delivery_card' ? `[任务交付${e.taskId ? ` task=${e.taskId}` : ''}]` : '[助手]';
    return `${role} ${redactor.redact(e.content).slice(0, 500)}`;
  });
  return { priorEvents, activeProjects, candidateTasks, taskSummaries, recentMsgs };
}
