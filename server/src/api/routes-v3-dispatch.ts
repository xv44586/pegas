import { planKey } from '../domain/session-harness.js';
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import type { DeliveryIntent, Task, TimelineEvent } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import { expandHome } from '../executor/run-manager-helpers.js';
import { protectedProjectRoot } from '../executor/run-workspace-source.js';
import { bindTelegramTaskAccount, telegramTaskAccount } from '../channels/telegram/account.js';
import type { RouterTrace } from '../domain/router-service.js';
import { changesApprovalDirection, resolveContinueTransition, taskReadbackScope, type TaskReadbackScope } from '../domain/task-transition.js';
import { bindRunWorkspacePolicy, restrictWorkspacePolicy, type ApprovalPolicy } from '../domain/workspace-policy.js';
import { recoverRoutedRun, routedRunPrefix } from '../scheduler/routed-message-runs.js';
import { stageApprovalRedirect } from './routes-approval-redirect.js';
import { dispatchRoutedSteer } from './routes-message-followups.js';
import { assertCurrentTarget, readTaskResult } from './routes-v3-message.js';
import { commitRoutingReceipt, projectRoutingReceipt, refreshRoutingReceipt, requireCurrentTelegramPhoto, type Receipt, type Reply, type RequestKey, type RoutingSource } from './routes-v3-clarification.js';
import type { ServerDeps } from './server.js';
import type { UploadedAttachment } from './upload-and-telegram.js';

export type V3TaskSelection =
  | { kind: 'create'; projectId: string | null; title: string; goal: string; upstreamTaskIds: string[]; workerProfile?: string; workspaceDir?: string }
  | { kind: 'continue'; taskId: string; expectedRunId?: string | null };

export function resolveRequestedWorkspaceDir(rawDir: string | null | undefined, homeDir: string): string | undefined {
  const trimmed = rawDir?.trim();
  if (!trimmed) return undefined;
  const expanded = expandHome(trimmed);
  let canonical: string;
  try {
    canonical = realpathSync(expanded);
    if (!statSync(canonical).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new HttpError(400, 'invalid_workspace_dir', '临时目录不存在或不可访问，请检查路径后重试。');
  }
  if (protectedProjectRoot(expanded, canonical, homeDir)) {
    throw new HttpError(403, 'workspace_path_denied', '临时目录与受保护的系统或凭据路径重叠，请更换目录。');
  }
  return canonical;
}

export interface V3DispatchMessage {
  source: RoutingSource;
  account: string;
  externalMessageId?: string | null;
  clientMessageId?: string;
  readbackScope?: TaskReadbackScope;
  text: string;
  rawText: string;
  attachments: UploadedAttachment[];
  intent: DeliveryIntent;
  trace: RouterTrace;
  planMode?: boolean;
  workspacePolicy?: ApprovalPolicy;
  request?: RequestKey;
}

interface BoundClarification {
  clarificationId: string;
  origin: TimelineEvent;
  complete: (receipt: Receipt) => string[];
  settle: (receipt: Receipt) => void;
}

export function configuredExecutor(deps: Pick<ServerDeps, 'settings' | 'executors'>): string {
  const configured = deps.settings?.getStored().defaultExecutor ?? 'pi';
  const available = deps.executors.listIds();
  return available.includes(configured) ? configured : (available[0] ?? 'mock');
}

function insertEvent(deps: ServerDeps, event: TimelineEvent): void {
  if (!deps.tasks.insertTimelineEvent(event)) throw new HttpError(409, 'message_id_conflict', '该来源的消息标识已被使用。');
}

function recordOrigin(
  deps: ServerDeps, message: V3DispatchMessage, taskId: string, runId: string | null, metadata: Record<string, unknown>,
  bound?: BoundClarification,
): string {
  const fields = { routerTrace: message.trace, routedTo: 'continue_task', ...metadata, attachments: message.attachments };
  if (bound) {
    const originId = bound.origin.id;
    const linked = { ...bound.origin.metadata, ...fields, routingClarificationId: bound.clarificationId };
    const result = deps.tx.db.prepare(`UPDATE timeline_events SET task_id = ?, run_id = ?, turn_id = ?, metadata_json = ?
      WHERE id = ? AND task_id IS NULL AND kind = 'user_message'`).run(taskId, runId, runId, JSON.stringify(linked), originId);
    if (result.changes !== 1) throw new HttpError(409, 'clarification_closed', '这条澄清已处理，请查看对应事项。');
    deps.tx.db.prepare('UPDATE timeline_events_fts SET task_id = ? WHERE event_id = ?').run(taskId, originId);
    return originId;
  }
  const id = `ev-${randomUUID()}`;
  insertEvent(deps, {
    id, taskId, runId, turnId: runId, sourceChannel: message.source, externalMessageId: message.externalMessageId ?? null,
    kind: 'user_message', content: message.text, steerConsumedByRunId: null,
    metadata: { ...fields, ...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}) },
    createdAt: new Date().toISOString(),
  });
  return id;
}

function makeNewTask(deps: ServerDeps, message: V3DispatchMessage, choice: Extract<V3TaskSelection, { kind: 'create' }>, activeRunId: string): Task {
  if (choice.projectId && !deps.projects.listActive().some((project) => project.id === choice.projectId)) {
    throw new HttpError(409, 'route_target_changed', '项目已变更。请重新选择事项归属。');
  }
  const workspaceMode: Task['workspaceMode'] = choice.workspaceDir && !choice.projectId
    ? { kind: 'directory', targetPath: choice.workspaceDir }
    : { kind: 'none' };
  const now = new Date().toISOString();
  return {
    id: `task-${randomUUID().slice(0, 8)}`, projectId: choice.projectId, title: choice.title,
    intent: message.text, clarifiedGoal: choice.goal, workspaceMode, workerProfile: choice.workerProfile ?? 'general',
    executionMode: 'standard', executorId: configuredExecutor(deps), status: 'queued', mergedAt: null,
    reopenedCount: 0, upstreamTaskIds: choice.upstreamTaskIds, activeRunId, createdAt: now, updatedAt: now,
  };
}

function queueNewRun(
  deps: ServerDeps, message: V3DispatchMessage, newRunId: string, choice: V3TaskSelection, target: Task | null,
  bound: BoundClarification | undefined, supersede: boolean,
): Receipt {
  const derived = target?.mergedAt
    ? makeNewTask(deps, message, {
      kind: 'create', projectId: target.projectId, title: target.title.replace(/\s*·\s*续/g, '').trim().slice(0, 48) || target.title,
      goal: `${target.clarifiedGoal ?? target.intent}\n\n[后续跟进] ${message.text}`, upstreamTaskIds: [target.id], workerProfile: target.workerProfile,
    }, newRunId) : null;
  const newTask = choice.kind === 'create' ? makeNewTask(deps, message, choice, newRunId) : derived;
  const task = newTask ?? deps.tasks.claimTaskReopen(target!.id, newRunId, {
    expectedActiveRunId: target!.activeRunId, requireUnaccepted: true, targetStatus: 'queued',
  }).nextTask;
  if (newTask) deps.tasks.insertTask(task);
  deps.tasks.writeAheadQueuedRun(task, newRunId, newTask ? undefined : {
    parentRunId: target!.activeRunId, triggerKind: 'rework_child', triggerInstruction: message.text,
  });
  if (deps.ops && (message.planMode || (derived && target && deps.ops.getKv(planKey(target.id))))) deps.ops.setKv(planKey(task.id), true);
  if (deps.ops) bindRunWorkspacePolicy(deps.ops, newRunId, deps.settings?.getStored().approvalPolicy ?? 'ask', message.workspacePolicy);
  const originEventId = recordOrigin(deps, message, task.id, newRunId, {
    taskOrigin: Boolean(newTask), routedTo: choice.kind === 'create' ? 'task' : 'continue_task',
    ...(supersede ? { routedSupersede: true } : {}),
  }, bound);
  return { statusCode: newTask ? 201 : 200, body: {
    route: 'task', task, reply: null, continued: choice.kind === 'continue', queued: true, originEventId, routerTrace: message.trace,
    ...(supersede ? { followUpMode: 'supersede' } : {}),
  } };
}

function stageContinue(
  deps: ServerDeps, message: V3DispatchMessage, choice: Extract<V3TaskSelection, { kind: 'continue' }>,
  bound?: BoundClarification,
): Receipt {
  const target = deps.tasks.getTask(choice.taskId);
  if (!target) throw new HttpError(409, 'task_target_missing', '找不到指定的事项。请重新选择。');
  const boundAccount = message.source === 'telegram' && deps.ops && telegramTaskAccount(deps.ops, target.id);
  if (boundAccount) {
    const telegram = deps.settings?.getTelegramStored();
    const owner = String(Number(telegram?.allowedUserId));
    const source = message.externalMessageId ?? bound?.origin.externalMessageId;
    if (source?.startsWith(`tg:${owner}:${boundAccount}:`) !== true) {
      throw new HttpError(409, 'telegram_photo_task_account_changed', '这件事项的手机来源已变更，请新建事项或在桌面继续。');
    }
    requireCurrentTelegramPhoto(deps, owner, source);
  }
  const readback = !message.attachments.length && (message.readbackScope ?? taskReadbackScope(message.rawText, [target.title]));
  if (readback) {
    message.trace.finalAction = 'task_readback';
    const originEventId = recordOrigin(deps, message, target.id, null, { routedTo: 'task_readback' }, bound);
    const reply = readTaskResult(deps, target, readback);
    const replyEventId = `ev-${randomUUID()}`;
    insertEvent(deps, {
      id: replyEventId, taskId: target.id, runId: null, sourceChannel: message.source, externalMessageId: null,
      kind: 'assistant_reply', content: reply, steerConsumedByRunId: null, createdAt: new Date().toISOString(),
      metadata: { routerTrace: message.trace, replyToEventId: originEventId },
    });
    return { statusCode: 200, body: { route: 'task', task: target, reply, continued: false, originEventId, replyEventId, routerTrace: message.trace } };
  }
  assertCurrentTarget(target, choice.expectedRunId);
  const hasAttachments = message.attachments.length > 0;
  const transition = resolveContinueTransition(target, message.intent, {
    hasAttachments, hasLiveHandle: Boolean(deps.runManager?.hasActiveHandle(target.id)),
    changesApprovalDirection: target.status === 'waiting_approval' && changesApprovalDirection(message.rawText, hasAttachments),
  });
  if (transition === 'confirm_approval_redirect') {
    const proposed = stageApprovalRedirect(deps, target, message.source, message.account,
      (runId) => recordOrigin(deps, message, target.id, null, { routedTo: 'approval_redirect', approvalRedirectForRunId: runId,
        workspacePolicy: restrictWorkspacePolicy(deps.settings?.getStored().approvalPolicy ?? 'ask', message.workspacePolicy) }, bound));
    return { statusCode: 200, body: { route: 'task', task: target, reply: proposed.reply, continued: false,
      originEventId: proposed.originEventId, replyEventId: proposed.id, approvalRedirectId: proposed.id, routerTrace: message.trace } };
  }
  if (transition === 'reject_paused') throw new HttpError(409, 'route_target_paused', target.status === 'waiting_approval'
    ? '请先处理这件事项的审批。' : '请先处理这件事项的预算暂停。');
  if (transition === 'require_clarification_reply') throw new HttpError(409, 'clarification_reply_required', '请从这件事项的澄清卡回复。');
  if (transition === 'append_queued' || transition === 'append_running' || transition === 'steer_running') {
    const followUpMode = transition === 'steer_running' ? 'steer' : 'append';
    const originEventId = recordOrigin(deps, message, target.id, null, {
      followUpMode, followUpStatus: 'queued', followUpInstruction: message.text, queuedForAfterRunId: target.activeRunId,
      workspacePolicy: restrictWorkspacePolicy(deps.settings?.getStored().approvalPolicy ?? 'ask', message.workspacePolicy),
      ...(followUpMode === 'steer' ? { v3SteerStatus: 'dispatching' } : {}),
    }, bound);
    const body: Reply = { route: 'task', task: target, reply: null, continued: true, originEventId, followUpMode, routerTrace: message.trace,
      ...(followUpMode === 'steer' ? { deliveryState: 'dispatching' } : { queued: true }) };
    return { statusCode: 200, body };
  }
  return queueNewRun(deps, message, `${routedRunPrefix}${randomUUID()}`, choice, target, bound, transition === 'supersede_rerun');
}

export async function dispatchV3Message(
  deps: ServerDeps, message: V3DispatchMessage,
  resolution: () => { selection: V3TaskSelection; bound?: BoundClarification; telegramPhotoAccount?: string },
): Promise<Receipt> {
  let extraEvents: string[] = [];
  let settle: BoundClarification['settle'] | undefined;
  const { receipt, created } = commitRoutingReceipt(deps, message.request, () => {
    const { selection, bound, telegramPhotoAccount } = resolution();
    const result = selection.kind === 'create'
      ? queueNewRun(deps, message, `${routedRunPrefix}${randomUUID()}`, selection, null, bound, false)
      : stageContinue(deps, message, selection, bound);
    if (telegramPhotoAccount && result.body.task && deps.ops) bindTelegramTaskAccount(deps.ops, result.body.task.id, telegramPhotoAccount);
    if (bound) {
      extraEvents = bound.complete(result);
      settle = bound.settle;
    }
    return result;
  });
  if (!created) return receipt;
  const { task, originEventId, replyEventId } = receipt.body;
  if (!task) return receipt;
  for (const eventId of [originEventId, replyEventId, ...extraEvents]) {
    if (eventId) deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId: task.id });
  }
  if (receipt.body.deliveryState === 'dispatching') {
    try {
      const accepted = await dispatchRoutedSteer(deps, task, message.text, originEventId);
      receipt.body.steerAccepted = accepted;
      receipt.body.followUpMode = accepted ? 'steer' : 'append';
      receipt.body.queued = !accepted;
      delete receipt.body.deliveryState;
    } catch (error) {
      const changed = error instanceof HttpError && error.code === 'route_target_changed';
      receipt.body.deliveryState = changed ? 'not_delivered' : 'unknown';
      receipt.body.reply = changed ? error.message : '未能确认插话是否送达。请查看当前轮进展。';
    }
    const finalReceipt = deps.tx.run(() => {
      const projected = projectRoutingReceipt(deps, receipt);
      refreshRoutingReceipt(deps, message.request, projected);
      settle?.(projected);
      return projected;
    });
    for (const eventId of [originEventId, ...extraEvents]) deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId: task.id });
    return finalReceipt;
  } else if (receipt.body.queued && receipt.body.followUpMode !== 'append' && task.activeRunId) {
    const run = deps.tasks.getRun(task.activeRunId);
    if (run && deps.runManager) void recoverRoutedRun(deps.config, deps.tasks, deps.runManager, run, deps.ops);
    deps.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'queued' });
  }
  return receipt;
}
