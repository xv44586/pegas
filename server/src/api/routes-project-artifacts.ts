import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '../domain/errors.js';
import { makeProjectArtifact } from '../domain/project-artifacts.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

export async function handleProjectArtifactRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  tasks: TaskRepository,
  readJson: (request: IncomingMessage) => Promise<unknown>,
): Promise<boolean> {
  const match = /^\/v1\/tasks\/([^/]+)\/artifacts\/project$/.exec(url.pathname);
  if (req.method !== 'POST' || !match?.[1]) return false;

  const input = await readJson(req);
  const task = tasks.getTask(match[1]);
  if (!task) throw new HttpError(404, 'not_found', 'Task not found.');
  if (task.status !== 'completed') {
    throw new HttpError(409, 'task_not_completed', '任务交付后才能补登记项目。');
  }

  const artifact = makeProjectArtifact({ taskId: task.id, runId: null, input, source: 'backfill' });
  tasks.insertArtifact(artifact);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ artifact }));
  return true;
}
