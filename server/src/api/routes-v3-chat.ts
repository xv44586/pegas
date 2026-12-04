import { HttpError } from '../domain/errors.js';
import type { TransactionManager } from '../storage/db.js';
import { readRoutingReceipt, type Receipt, type RequestKey, type RoutingReceiptDeps } from './routes-v3-clarification.js';
import type { ChatReply } from './routes-message-replies.js';

type ChatDeps = RoutingReceiptDeps & { tx: TransactionManager };
const activeChats = new WeakMap<TransactionManager, Map<string, Promise<Receipt>>>();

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

export async function resolveChatReply(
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
