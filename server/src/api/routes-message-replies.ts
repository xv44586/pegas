import { randomUUID } from 'node:crypto';
import type { TimelineEvent } from '@pegas/contracts';
import type { RouterTrace } from '../domain/router-service.js';
import type { ServerDeps } from './server.js';

export function recordAssistantReply(
  deps: ServerDeps,
  sourceChannel: TimelineEvent['sourceChannel'],
  routerTrace: RouterTrace | null,
  sourceUserText: string,
  reply: string,
  taskId: string | null = null,
  extraMeta?: Record<string, unknown>,
): string {
  const eventId = `ev-${randomUUID().slice(0, 8)}`;
  deps.tasks.insertTimelineEvent({
    id: eventId, taskId, runId: null, sourceChannel, externalMessageId: null,
    kind: 'assistant_reply', content: reply, steerConsumedByRunId: null,
    metadata: { ...(routerTrace ? { routerTrace } : {}), sourceUserText, ...(extraMeta ?? {}) },
    createdAt: new Date().toISOString(),
  });
  deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId });
  return eventId;
}
