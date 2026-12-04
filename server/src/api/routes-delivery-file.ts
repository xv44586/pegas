import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { deliveryTextPath } from '@pegas/contracts';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { EXIT, visit } from 'unist-util-visit';
import type { PegasConfig } from '../config.js';
import { HttpError } from '../domain/errors.js';
import { decodeRouteParam } from './http-utils.js';
import type { ServerDeps } from './server.js';

const MAX_FILE_BYTES = 1024 * 1024;
function unavailable(): HttpError {
  return new HttpError(404, 'delivery_file_unavailable', '找不到可预览的交付文件，文件可能已移动或超出预览范围。');
}

function hasReference(markdown: string, path: string): boolean {
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  let direct = false;
  visit(fromMarkdown(markdown), (node) => {
    if (node.type === 'inlineCode' && deliveryTextPath(node.value, 'literal') === path ||
        node.type === 'link' && deliveryTextPath(node.url) === path) {
      direct = true;
      return EXIT;
    }
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === 'linkReference') references.add(node.identifier);
  });
  return direct || [...references].some((id) => deliveryTextPath(definitions.get(id) ?? '') === path);
}

function isVisibleChild(base: string, path: string): boolean {
  const local = relative(base, path);
  return Boolean(local) && !isAbsolute(local) && local.split(sep).every((part) => !part.startsWith('.'));
}

async function readDeliveryFile(workDir: string, config: PegasConfig, path: string): Promise<Buffer> {
  try {
    const requested = path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(workDir, path);
    const [base, home, actual] = await Promise.all([realpath(workDir), realpath(config.homeDir), realpath(requested)]);
    if (!isVisibleChild(workDir, requested) || !isVisibleChild(base, actual) || !deliveryTextPath(actual, 'literal')) throw unavailable();
    const underHome = relative(home, actual);
    if (!isAbsolute(underHome) && !underHome.startsWith('..' + sep)) {
      // Legacy general runs write reports directly into PEGAS_HOME. The only
      // scoped subdirectories eligible here are Run worktrees.
      if (underHome.includes(sep)) {
        const worktrees = await realpath(config.worktreesDir);
        if (!isVisibleChild(worktrees, base)) throw unavailable();
      } else if (!/\.(?:md|markdown|txt|csv|tsv)$/i.test(underHome)) {
        throw unavailable();
      }
    }

    const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_FILE_BYTES) throw unavailable();
      const current = await stat(actual);
      if (await realpath(actual) !== actual || current.ino !== info.ino || current.dev !== info.dev) throw unavailable();
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return bytes.subarray(0, offset);
    } finally {
      await handle.close();
    }
  } catch {
    throw unavailable();
  }
}

export async function tryHandleDeliveryFile(
  req: IncomingMessage, res: ServerResponse, url: URL, deps: Pick<ServerDeps, 'config' | 'tasks'>,
): Promise<boolean> {
  const match = /^\/v1\/deliveries\/([^/]+)\/file$/.exec(url.pathname);
  if (req.method !== 'GET' || !match?.[1]) return false;

  let eventId: string;
  try { eventId = decodeURIComponent(match[1]); } catch { throw unavailable(); }
  const path = deliveryTextPath(url.searchParams.get('path') ?? '', 'literal');
  const event = deps.tasks.getTimelineEventById(eventId);
  if (!path || event?.kind !== 'delivery_card' || !event.taskId || !event.runId || !hasReference(event.content, path)) {
    throw unavailable();
  }
  const run = deps.tasks.listRunsByTask(event.taskId).find((item) => item.id === event.runId);
  if (!run?.worktreePath || run.status !== 'succeeded') throw unavailable();
  const taskId = event.taskId;
  const isCurrent = () => !deps.config.piRpcBinary || deps.tasks.getTask(taskId)?.activeRunId === run.id;
  if (!isCurrent()) throw unavailable();
  const text = await readDeliveryFile(run.worktreePath, deps.config, path);
  if (!isCurrent()) throw unavailable();
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
  return true;
}

export function tryHandleTaskDelivery(
  req: IncomingMessage, res: ServerResponse, url: URL, { tasks }: Pick<ServerDeps, 'tasks'>,
): boolean {
  const match = /^\/v1\/tasks\/([^/]+)\/deliveries\/([^/]+)$/.exec(url.pathname);
  if (req.method !== 'GET' || !match?.[1] || !match[2]) return false;
  const taskId = decodeRouteParam(match[1], 'taskId');
  const event = tasks.getTimelineEventById(decodeRouteParam(match[2], 'eventId'));
  if (event?.kind !== 'delivery_card' || event.taskId !== taskId
    || (event.runId && tasks.getRun(event.runId)?.taskId !== taskId)) {
    throw new HttpError(404, 'not_found', 'Delivery not found for this task.');
  }
  const { id, runId, content } = event;
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ id, taskId, runId, content, partial: event.metadata.partial === true }));
  return true;
}
