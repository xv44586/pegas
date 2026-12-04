import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { Task } from '@pegas/contracts';
import type { UploadedAttachment } from './upload-and-telegram.js';
import type { RouterTrace } from '../domain/router-service.js';
import { HttpError } from '../domain/errors.js';
import { sanitizeSteerText, steerDigest } from '../domain/steering-evidence.js';
import { queueRoutedFollowUpRetry, recoverRoutedRun, routedRunPrefix } from '../scheduler/routed-message-runs.js';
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

export function handleRoutedFollowUpRetry(deps: ServerDeps, res: ServerResponse, taskId: string, body: TaskReopenInput): boolean {
  const { config, tasks, ops, runManager, sse } = deps;
  if (!config.piRpcBinary || !ops || !body.expectedFailedRunId || body.instruction?.trim() || body.mode === 'rework_child'
    || (body.baseRunId && body.baseRunId !== body.expectedFailedRunId)) return false;
  if (!runManager) throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
  const retry = queueRoutedFollowUpRetry({ config, tasks, ops }, taskId, body.expectedFailedRunId, `${routedRunPrefix}${randomUUID()}`, body.executorId);
  if (!retry) return false;
  const { task, run } = retry;
  sse.broadcast({ type: 'task_updated', taskId, status: 'queued' });
  void recoverRoutedRun(config, tasks, runManager, run, ops);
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

export function loadMessageRoutingSnapshot(
  deps: Pick<ServerDeps, 'tasks' | 'projects'>,
  explicitTaskIds: Array<string | null | undefined>,
) {
  const priorEvents = deps.tasks.listTimelineEvents(14);
  const activeProjects = deps.projects.listActive();
  const taskMap = new Map<string, Task>();
  const activeTasks = deps.tasks.listActiveTasks();
  const activeRank = (status: Task['status']) => status === 'waiting_approval' || status === 'waiting_continue' ? 0 : status === 'running' ? 1 : 2;
  for (const t of activeTasks.sort((a, b) => activeRank(a.status) - activeRank(b.status) || b.updatedAt.localeCompare(a.updatedAt)).slice(0, 8)) taskMap.set(t.id, t);
  for (const id of explicitTaskIds) {
    const explicit = id ? deps.tasks.getTask(id) : null;
    if (explicit) taskMap.set(explicit.id, explicit);
  }
  for (const t of deps.tasks.listTasks(20)) {
    if (!taskMap.has(t.id)) taskMap.set(t.id, t);
  }
  const candidateTasks = Array.from(taskMap.values()).slice(0, 12);
  const taskSummaries: Record<string, string> = {};
  for (const t of candidateTasks) {
    const deliv = [...priorEvents].reverse().find((e) => e.taskId === t.id && e.kind === 'delivery_card');
    if (deliv) taskSummaries[t.id] = deliv.content.slice(0, 600);
    else {
      const lastRun = deps.tasks.listRunsByTask(t.id)[0];
      if (lastRun?.summary || lastRun?.errorMessage) taskSummaries[t.id] = (lastRun.summary ?? lastRun.errorMessage ?? '').slice(0, 600);
    }
  }
  const recentMsgs = priorEvents.map((e) => {
    const role = e.kind === 'user_message' ? '[用户]' : e.kind === 'delivery_card' ? `[任务交付${e.taskId ? ` task=${e.taskId}` : ''}]` : '[助手]';
    return `${role} ${e.content.slice(0, 500)}`;
  });
  return { priorEvents, activeProjects, candidateTasks, taskSummaries, recentMsgs };
}
