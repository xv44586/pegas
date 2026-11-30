import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

export interface WatchdogRouteDeps {
  watchdog?: TaskWatchdog;
  tasks?: TaskRepository;
}

export async function tryHandleWatchdogRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: WatchdogRouteDeps,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  const path = url.pathname;

  // GET /v1/ops/liveness
  if (method === 'GET' && path === '/v1/ops/liveness') {
    const snapshots = deps.watchdog ? deps.watchdog.listSnapshots() : [];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ snapshots, checkedAt: new Date().toISOString() }));
    return true;
  }

  // POST /v1/tasks/:id/probe
  const probeMatch = /^\/v1\/tasks\/([^/]+)\/probe$/.exec(path);
  if (method === 'POST' && probeMatch?.[1] && deps.tasks) {
    const taskId = probeMatch[1];
    const task = deps.tasks.getTask(taskId);
    if (!task) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found', message: 'Task not found.' }));
      return true;
    }
    if (task.status !== 'running' && task.status !== 'queued') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, snapshot: null, status: task.status }));
      return true;
    }
    const snapshot = deps.watchdog ? deps.watchdog.probeTask(taskId, { force: true }) : null;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, snapshot, status: task.status }));
    return true;
  }

  return false;
}
