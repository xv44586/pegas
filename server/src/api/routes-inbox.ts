import type { IncomingMessage, ServerResponse } from 'node:http';
import { InboxStateActionSchema } from '@pegas/contracts';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { SseHub } from './sse-hub.js';

export interface InboxRouteDeps {
  alwaysOn?: AlwaysOnRepository;
  sse?: SseHub;
  readJson: (req: IncomingMessage) => Promise<unknown>;
}

export async function tryHandleInboxRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: InboxRouteDeps,
): Promise<boolean> {
  if (!deps.alwaysOn) return false;

  if (req.method === 'GET' && url.pathname === '/v1/inbox') {
    const rawLimit = Number(url.searchParams.get('limit') ?? '150');
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.floor(rawLimit))) : 150;
    const items = deps.alwaysOn.listInboxOutbox(limit);
    const unreadCount = deps.alwaysOn.countUnreadOutbox();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items, unreadCount }));
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/v1/inbox/state') {
    const body = (await deps.readJson(req)) as { action?: unknown; ids?: unknown };
    const parsedAction = InboxStateActionSchema.safeParse(body?.action);
    if (!parsedAction.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Valid action (read|unread|archive|unarchive|read_all) is required.' }));
      return true;
    }
    const rawIds = Array.isArray(body?.ids) ? body.ids.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
    if (parsedAction.data !== 'read_all' && rawIds.length > 500) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'ids cannot exceed 500 items per request.' }));
      return true;
    }
    const updated = deps.alwaysOn.updateOutboxReadState(parsedAction.data, rawIds);
    const unreadCount = deps.alwaysOn.countUnreadOutbox();
    if (updated > 0) {
      deps.sse?.broadcast({ type: 'timeline_updated', eventId: `inbox:${Date.now()}`, taskId: null });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, updated, unreadCount }));
    return true;
  }

  return false;
}
