import type { ServerResponse } from 'node:http';
import type { ChatReplyStreamEvent, TimelineEvent } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import type { RouterTrace } from '../domain/router-service.js';
import type { TransactionManager } from '../storage/db.js';
import { commitRoutingReceipt, readRoutingReceipt, sendRoutingReceipt, type Receipt, type Reply, type RequestKey, type RoutingReceiptDeps } from './routes-v3-clarification.js';
import { recordAssistantReply, type ChatReply } from './routes-message-replies.js';
import type { SseHub } from './sse-hub.js';

type ChatDeps = RoutingReceiptDeps & { tx: TransactionManager };
const activeChats = new WeakMap<TransactionManager, Map<string, Promise<Receipt>>>();

export function commitChatReply(deps: ChatDeps & { sse: SseHub }, data: {
  request?: RequestKey; sourceChannel: TimelineEvent['sourceChannel']; routerTrace: RouterTrace; text: string;
  recordOrigin: () => string;
}, { reply, usage, interrupted, usageUnknown }: ChatReply): Receipt {
  const { request, sourceChannel, routerTrace, text, recordOrigin } = data;
  const { receipt, created } = commitRoutingReceipt(deps, request, () => {
    const originEventId = recordOrigin();
    const replyEventId = recordAssistantReply(deps, sourceChannel, routerTrace, text, reply, null, {
      replyToEventId: originEventId,
      ...(interrupted ? { chatInterrupted: true } : {}),
      ...(usageUnknown ? { chatUsageUnknown: true } : {}),
    }, false);
    if (usage) deps.ops?.recordUsage(usage);
    return { statusCode: 200, body: { route: 'chat', reply, task: null, originEventId, replyEventId, routerTrace } };
  });
  if (created) {
    deps.sse.broadcast({ type: 'timeline_updated', eventId: receipt.body.originEventId, taskId: null });
    if (receipt.body.replyEventId) deps.sse.broadcast({ type: 'timeline_updated', eventId: receipt.body.replyEventId, taskId: null });
  }
  return receipt;
}

export function readChatFlight(deps: ChatDeps, request: RequestKey | undefined): Promise<Receipt> | undefined {
  if (!request) return;
  const claim = deps.ops?.getKv<{ fingerprint: string; chatPending?: boolean }>(request.key);
  if (!claim?.chatPending) return;
  if (claim.fingerprint !== request.fingerprint) {
    throw new HttpError(409, 'message_id_conflict', '同一消息标识已用于另一条消息。');
  }
  const flight = activeChats.get(deps.tx)?.get(request.key);
  if (!flight) {
    throw new HttpError(409, 'chat_reply_interrupted', '上一次回复已中断，模型可能已收到请求。请发送一条新消息重试。');
  }
  return flight;
}

async function resolveChatReply(
  deps: ChatDeps, request: RequestKey | undefined, generate: () => Promise<ChatReply>, commit: (reply: ChatReply) => Receipt,
): Promise<Receipt> {
  if (!request || !deps.ops) return commit(await generate());
  const existing = readRoutingReceipt(deps, request);
  if (existing) return existing;
  const flight = readChatFlight(deps, request);
  if (flight) return flight;

  if (!deps.ops.insertKvIfAbsent(request.key, { fingerprint: request.fingerprint, chatPending: true })) {
    const recorded = readRoutingReceipt(deps, request);
    if (recorded) return recorded;
    throw new HttpError(409, 'chat_reply_interrupted', '这条消息已交给模型处理。请等待回复或发送一条新消息。');
  }
  const pending = activeChats.get(deps.tx) ?? new Map<string, Promise<Receipt>>();
  activeChats.set(deps.tx, pending);
  const result = Promise.resolve().then(generate).then(commit);
  pending.set(request.key, result);
  try {
    return await result;
  } finally {
    pending.delete(request.key);
  }
}

export async function sendV3ChatReply(
  deps: ChatDeps, res: ServerResponse, request: RequestKey | undefined, accept: string | undefined,
  generate: (emit?: (text: string) => void) => Promise<ChatReply>, commit: (reply: ChatReply) => Receipt,
): Promise<void> {
  const wantsStream = request && accept?.split(',').some((entry) => entry.trim() === 'text/event-stream');
  let streaming = false;
  const packet = (event: ChatReplyStreamEvent<Reply>) => `data: ${JSON.stringify(event)}\n\n`;
  const emit = (delta: string) => {
    if (res.destroyed || res.writableEnded) return;
    if (!streaming) {
      streaming = true;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    }
    if (res.writableLength > 256 * 1024) { res.destroy(); return; }
    res.write(packet({ type: 'delta', text: delta }));
  };
  try {
    const receipt = await resolveChatReply(deps, request, () => generate(wantsStream ? emit : undefined), commit);
    if (res.destroyed) return;
    if (streaming) res.end(packet({ type: 'done', receipt: receipt.body }));
    else sendRoutingReceipt(res, receipt);
  } catch (error) {
    if (!streaming) throw error;
    if (!res.destroyed) res.end(packet({
      type: 'error', code: 'chat_reply_interrupted', message: '这次回复未能保存。模型可能已处理请求。请发送新消息重试。',
    }));
  }
}
