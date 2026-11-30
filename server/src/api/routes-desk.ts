import type { IncomingMessage, ServerResponse } from 'node:http';
import { CreateDeskInputSchema, UpdateDeskInputSchema } from '@pegas/contracts';
import type { DeskRunner } from '../domain/desk-runner.js';
import type { DeskWatcher } from '../domain/desk-watcher.js';
import type { DeskRepository } from '../storage/repositories/desk-repo.js';

export interface DeskRouteDeps {
  deskRepo?: DeskRepository;
  deskWatcher?: DeskWatcher;
  deskRunner?: DeskRunner;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
}

export async function tryHandleDeskRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DeskRouteDeps,
): Promise<boolean> {
  if (!deps.deskRepo) return false;
  const method = req.method ?? 'GET';
  const path = url.pathname;

  if (method === 'GET' && path === '/v1/desks') {
    const desks = deps.deskRepo.listDesks().map((d) => ({
      ...d,
      snapshots: deps.deskRepo!.listSnapshots(d.id),
    }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ desks }));
    return true;
  }

  if (method === 'POST' && path === '/v1/desks') {
    const parsed = CreateDeskInputSchema.safeParse(await deps.readJson(req));
    if (!parsed.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid desk input' }));
      return true;
    }
    try {
      const desk = deps.deskRepo.createDesk(parsed.data);
      deps.deskWatcher?.reloadDesk(desk.id);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ desk }));
    } catch (err) {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Desk already exists' }));
    }
    return true;
  }

  const trigMatch = /^\/v1\/desks\/([^/]+)\/trigger$/.exec(path);
  if (method === 'POST' && trigMatch?.[1] && deps.deskWatcher) {
    const body = (await deps.readJson(req)) as { force?: boolean };
    const result = await deps.deskWatcher.triggerNow(trigMatch[1], { force: Boolean(body?.force) });
    res.writeHead(result.ok ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
    return true;
  }

  const promMatch = /^\/v1\/desks\/([^/]+)\/promote$/.exec(path);
  if (method === 'POST' && promMatch?.[1] && deps.deskRunner) {
    const body = (await deps.readJson(req)) as { subdir?: string };
    const task = deps.deskRunner.promoteToTask(promMatch[1], body?.subdir ?? '.');
    if (!task) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Desk or snapshot not found' }));
      return true;
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ task }));
    return true;
  }

  const idMatch = /^\/v1\/desks\/([^/]+)$/.exec(path);
  if (idMatch?.[1]) {
    const id = idMatch[1];
    if (method === 'PUT') {
      const parsed = UpdateDeskInputSchema.safeParse(await deps.readJson(req));
      if (!parsed.success) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid update' }));
        return true;
      }
      try {
        const updated = deps.deskRepo.updateDesk(id, parsed.data);
        if (!updated) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Desk not found' }));
          return true;
        }
        deps.deskWatcher?.reloadDesk(id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ desk: updated }));
      } catch (err) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Desk update conflict' }));
      }
      return true;
    }
    if (method === 'DELETE') {
      const deleted = deps.deskRepo.deleteDesk(id);
      deps.deskWatcher?.reloadDesk(id);
      res.writeHead(deleted ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: deleted }));
      return true;
    }
  }

  return false;
}
