import { createHash, randomUUID } from 'node:crypto';
import type { DeliveryIntent, Task, TimelineEvent } from '@pegas/contracts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '../domain/errors.js';
import { telegramAccount } from '../channels/telegram/account.js';
import type { RouterTrace } from '../domain/router-service.js';
import type { TaskReadbackScope } from '../domain/task-transition.js';
import type { ServerDeps } from './server.js';

type Origin = Omit<TimelineEvent, 'id' | 'kind'>;
type ClarificationDeps = Pick<ServerDeps, 'tx' | 'tasks' | 'ops' | 'sse'>;
export type RoutingReceiptDeps = Pick<ClarificationDeps, 'tasks' | 'ops'> & { tx: Pick<ClarificationDeps['tx'], 'run'> };
export interface Reply {
  route: 'chat' | 'task';
  task: Task | null;
  reply: string | null;
  originEventId: string;
  replyEventId?: string;
  clarificationId?: string;
  approvalRedirectId?: string;
  continued?: boolean;
  followUpMode?: 'steer' | 'append' | 'supersede';
  queued?: boolean;
  steerAccepted?: boolean;
  steerApplied?: boolean;
  deliveryState?: 'dispatching' | 'unknown' | 'not_delivered';
  routerTrace: RouterTrace;
}
export interface Receipt { statusCode: number; body: Reply }
export interface RequestKey { key: string; fingerprint: string }
export type RoutingSource = 'web' | 'telegram';

export function routingSource(req: IncomingMessage, deps: Pick<ServerDeps, 'telegramIngressToken'>, raw: unknown): RoutingSource {
  if (raw === undefined || raw === 'web') return 'web';
  if (raw === 'telegram' && deps.telegramIngressToken && req.headers['x-pegas-telegram-ingress'] === deps.telegramIngressToken) return raw;
  throw new HttpError(403, 'message_source_forbidden', '该消息来源不允许使用这个入口。');
}

export function routingAccount(source: RoutingSource, value: unknown): string {
  if (source === 'web') return 'web';
  if (typeof value === 'string' && /^[1-9][0-9]{0,16}$/.test(value)) return `telegram:${value}`;
  throw new HttpError(400, 'invalid_telegram_account', 'Telegram 消息缺少有效的来源标识。');
}

export function requireCurrentTelegramPhoto(
  deps: Pick<ServerDeps, 'settings'>, chatId: string | undefined, messageId: string | null | undefined,
): string {
  const telegram = deps.settings?.getTelegramStored();
  const account = telegram?.enabled && telegram.botToken && typeof chatId === 'string' && Number(chatId) === Number(telegram.allowedUserId)
    ? telegramAccount(telegram.botToken, Number(chatId)) : null;
  if (!account || !messageId?.startsWith(`tg:${chatId}:${account}:`)) {
    throw new HttpError(403, 'telegram_photo_account_changed', 'Telegram 图片来源已失效。');
  }
  return account;
}

export function sendRoutingReceipt(res: ServerResponse, receipt: Receipt): void {
  res.writeHead(receipt.statusCode, { 'content-type': 'application/json' });
  res.end(JSON.stringify(receipt.body));
}

export function routingClarificationKey(source: string, messageId: unknown, input: object): RequestKey | undefined {
  if (messageId === undefined || messageId === null) return;
  if (typeof messageId !== 'string' || !/^[A-Za-z0-9:_-]{1,160}$/.test(messageId)) {
    throw new HttpError(400, 'invalid_message_id', '消息标识格式无效。');
  }
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  return { key: `router.message.${source}.${hash(messageId)}`, fingerprint: hash(JSON.stringify(input)) };
}

export function readRoutingReceipt(deps: Pick<RoutingReceiptDeps, 'tasks' | 'ops'>, request?: RequestKey): Receipt | undefined {
  if (!request) return;
  const previous = deps.ops?.getKv<{ fingerprint: string; receipt?: Receipt }>(request.key);
  if (!previous) return;
  if (previous.fingerprint !== request.fingerprint) throw new HttpError(409, 'message_id_conflict', '同一消息标识已用于另一条消息。');
  return previous.receipt && projectRoutingReceipt(deps, previous.receipt);
}

export function projectRoutingReceipt(deps: Pick<ClarificationDeps, 'tasks'>, receipt: Receipt): Receipt {
  if (receipt.body.approvalRedirectId && receipt.body.task) {
    const prompt = deps.tasks.getTimelineEventById(receipt.body.approvalRedirectId);
    const state = prompt?.metadata.approvalRedirect as { status?: unknown; parentRunId?: unknown; resumedRunId?: unknown } | undefined;
    const task = deps.tasks.getTask(receipt.body.task.id);
    if (task && state?.status === 'confirmed') {
      return { ...receipt, body: { ...receipt.body, task, continued: true, reply: '已放弃原审批并提交新指令。',
        queued: task.status === 'queued' && task.activeRunId === state.resumedRunId } };
    }
    if (task && state && (task.status !== 'waiting_approval' || task.activeRunId !== state.parentRunId)) {
      return { ...receipt, body: { ...receipt.body, task, reply: '原审批已处理，请查看事项当前状态。' } };
    }
    return receipt;
  }
  if (!['steer', 'append'].includes(receipt.body.followUpMode ?? '') && receipt.body.deliveryState !== 'dispatching') return receipt;
  const origin = deps.tasks.getTimelineEventById(receipt.body.originEventId);
  const body = { ...receipt.body };
  const status = origin?.metadata.v3SteerStatus;
  if (status === 'accepted' || status === 'requesting' || status === 'applied') {
    delete body.deliveryState;
    body.reply = null;
    body.queued = false;
    body.steerAccepted = true;
    if (status === 'applied') body.steerApplied = true;
  } else if (status === 'unknown') {
    body.deliveryState = 'unknown';
    delete body.steerAccepted;
    delete body.steerApplied;
    body.queued = false;
    body.reply = origin?.metadata.followUpStatus === 'cancelled'
      ? '已放弃继续跟进。原插话是否送达仍未确认。' : '未能确认插话是否送达。请查看当前轮进展。';
  } else if (origin?.metadata.followUpStatus === 'cancelled') {
    delete body.steerAccepted;
    delete body.steerApplied;
    body.deliveryState = 'not_delivered';
    body.queued = false;
    body.reply = body.followUpMode === 'append' ? '这条跟进已取消。' : '这件事项已切换执行轮次。请看一下当前状态再发送。';
  } else if (origin?.metadata.followUpNeedsReview || (origin?.metadata.followUpMode === 'append' && origin.steerConsumedByRunId)) {
    delete body.deliveryState;
    delete body.steerAccepted;
    delete body.steerApplied;
    body.followUpMode = 'append';
    body.queued = false;
    body.reply = origin.steerConsumedByRunId ? '已接续追加。' : '旧轮已替换，跟进待处理。';
  } else if (origin?.metadata.followUpMode === 'append' && body.followUpMode === 'steer') {
    delete body.deliveryState;
    body.followUpMode = 'append';
    body.queued = true;
    body.steerAccepted = false;
  }
  return { ...receipt, body };
}

export function commitRoutingReceipt(
  deps: RoutingReceiptDeps, request: RequestKey | undefined, write: () => Receipt,
): { receipt: Receipt; created: boolean } {
  return deps.tx.run(() => {
    const existing = readRoutingReceipt(deps, request);
    if (existing) return { receipt: existing, created: false };
    const receipt = write();
    if (request) deps.ops?.setKv(request.key, { fingerprint: request.fingerprint, receipt });
    return { receipt, created: true };
  });
}

export function refreshRoutingReceipt(deps: ClarificationDeps, request: RequestKey | undefined, receipt: Receipt): void {
  if (request) deps.ops?.setKv(request.key, { fingerprint: request.fingerprint, receipt });
}

export function openRoutingClarification(
  deps: ClarificationDeps, origin: Origin, reply: string, routerTrace: RouterTrace, request?: RequestKey,
  context?: { intent: DeliveryIntent; account: string; readbackScope?: TaskReadbackScope },
): Receipt {
  const opened = commitRoutingReceipt(deps, request, () => {
    const originEventId = `ev-${randomUUID()}`;
    const clarificationId = `ev-${randomUUID()}`;
    const prompt: TimelineEvent = {
      id: clarificationId, taskId: null, runId: null, sourceChannel: origin.sourceChannel, externalMessageId: null,
      kind: 'assistant_reply', content: reply, steerConsumedByRunId: null, createdAt: new Date().toISOString(),
      metadata: { routerTrace, replyToEventId: originEventId, routingClarification: { originEventId, status: 'pending', ...context } },
    };
    if (!deps.tasks.insertTimelineEvent({ ...origin, id: originEventId, kind: 'user_message',
      metadata: { ...origin.metadata, routingClarificationId: clarificationId },
    }) || !deps.tasks.insertTimelineEvent(prompt)) {
      throw new HttpError(409, 'message_id_conflict', '该来源的消息标识已被使用。');
    }
    return { statusCode: 200, body: { route: 'chat', task: null, reply, originEventId, replyEventId: clarificationId, clarificationId, routerTrace } };
  });
  if (opened.created) {
    deps.sse.broadcast({ type: 'timeline_updated', eventId: opened.receipt.body.originEventId, taskId: null });
    const eventId = opened.receipt.body.replyEventId;
    if (eventId) deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId: null });
  }
  return opened.receipt;
}
