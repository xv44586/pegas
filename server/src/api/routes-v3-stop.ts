import { randomUUID } from 'node:crypto';
import type { Stage0Command } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import type { RouterTrace } from '../domain/router-service.js';
import { recordAssistantReply } from './routes-message-replies.js';
import { commitRoutingReceipt, readRoutingReceipt, routingClarificationKey, type RequestKey, type RoutingReceiptDeps, type RoutingSource } from './routes-v3-clarification.js';
import type { ServerDeps } from './server.js';

export function telegramStopRequest(account: string, messageId: string | null | undefined) {
  return routingClarificationKey(account, messageId, {
    text: '/stop', mode: 'auto', taskId: null, replyToTaskId: null, deliveryIntent: 'steer', attachments: [],
  });
}

export function stopFromMessage(
  deps: RoutingReceiptDeps & Partial<Pick<ServerDeps, 'sse' | 'emergencyStop'>>,
  { source, account, identity, externalMessageId, request }: {
    source: RoutingSource; account: string; identity?: string | null; externalMessageId?: string | null; request?: RequestKey;
  },
) {
  const recorded = readRoutingReceipt(deps, request);
  if (recorded) return recorded;
  if (!deps.emergencyStop) throw new HttpError(503, 'emergency_stop_unavailable', '无法连接急停控制。');
  const state = deps.emergencyStop.stop(identity ? JSON.stringify([account, identity]) : undefined);
  const decision: Stage0Command = { command: 'stop_all' };
  const routerTrace: RouterTrace = { stage: 0, systemPrompt: '', userPrompt: '/stop',
    rawResponse: JSON.stringify(decision), decision, finalAction: decision.command };
  const { receipt, created } = commitRoutingReceipt(deps, request, () => {
    const originEventId = `ev-${randomUUID()}`;
    if (!deps.tasks.insertTimelineEvent({ id: originEventId, taskId: null, runId: null, sourceChannel: source,
      externalMessageId: externalMessageId ?? null, kind: 'user_message', content: '/stop', steerConsumedByRunId: null,
      metadata: { routerTrace, ...(source === 'web' && identity ? { clientMessageId: identity } : {}) },
      createdAt: new Date().toISOString() })) {
      throw new HttpError(409, 'message_id_conflict', '该来源的消息标识已被使用。');
    }
    const replyEventId = recordAssistantReply(deps, source, routerTrace, '/stop', state.message, null, { replyToEventId: originEventId }, false);
    return { statusCode: 200, body: { route: 'chat', reply: state.message, task: null, originEventId, replyEventId, routerTrace } };
  });
  if (created) {
    deps.sse?.broadcast({ type: 'timeline_updated', eventId: receipt.body.originEventId, taskId: null });
    if (receipt.body.replyEventId) deps.sse?.broadcast({ type: 'timeline_updated', eventId: receipt.body.replyEventId, taskId: null });
  }
  return receipt;
}
