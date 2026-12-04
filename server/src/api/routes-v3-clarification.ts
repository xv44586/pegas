import { createHash, randomUUID } from 'node:crypto';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import type { RouterTrace } from '../domain/router-service.js';
import type { ServerDeps } from './server.js';

type Origin = Omit<TimelineEvent, 'id' | 'kind'>;
type ClarificationDeps = Pick<ServerDeps, 'tx' | 'tasks' | 'ops' | 'sse'>;
interface Reply {
  route: 'chat' | 'task';
  task: Task | null;
  reply: string | null;
  originEventId: string;
  replyEventId?: string;
  clarificationId?: string;
  routerTrace: RouterTrace;
}
interface Receipt { statusCode: number; body: Reply }
interface RequestKey { key: string; fingerprint: string }

export function routingClarificationKey(source: string, messageId: unknown, input: object): RequestKey | undefined {
  if (messageId === undefined || messageId === null) return;
  if (typeof messageId !== 'string' || !/^[A-Za-z0-9:_-]{1,160}$/.test(messageId)) {
    throw new HttpError(400, 'invalid_message_id', '消息标识格式无效。');
  }
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  return { key: `router.message.${source}.${hash(messageId)}`, fingerprint: hash(JSON.stringify(input)) };
}

export function readRoutingReceipt(deps: ClarificationDeps, request?: RequestKey): Receipt | undefined {
  if (!request) return;
  const previous = deps.ops?.getKv<{ fingerprint: string; receipt: Receipt }>(request.key);
  if (!previous) return;
  if (previous.fingerprint !== request.fingerprint) throw new HttpError(409, 'message_id_conflict', '同一消息标识已用于另一条消息。');
  return previous.receipt;
}

export function commitRoutingReceipt(
  deps: ClarificationDeps, request: RequestKey | undefined, write: () => Receipt,
): { receipt: Receipt; created: boolean } {
  return deps.tx.run(() => {
    const existing = readRoutingReceipt(deps, request);
    if (existing) return { receipt: existing, created: false };
    const receipt = write();
    if (request) deps.ops?.setKv(request.key, { fingerprint: request.fingerprint, receipt });
    return { receipt, created: true };
  });
}

export function openRoutingClarification(
  deps: ClarificationDeps, origin: Origin, reply: string, routerTrace: RouterTrace, request?: RequestKey,
): Receipt {
  const opened = commitRoutingReceipt(deps, request, () => {
    const originEventId = `ev-${randomUUID()}`;
    const clarificationId = `ev-${randomUUID()}`;
    const prompt: TimelineEvent = {
      id: clarificationId, taskId: null, runId: null, sourceChannel: origin.sourceChannel, externalMessageId: null,
      kind: 'assistant_reply', content: reply, steerConsumedByRunId: null, createdAt: new Date().toISOString(),
      metadata: { routerTrace, replyToEventId: originEventId, routingClarification: { originEventId, status: 'pending' } },
    };
    if (!deps.tasks.insertTimelineEvent({ ...origin, id: originEventId, kind: 'user_message' }) || !deps.tasks.insertTimelineEvent(prompt)) {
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
