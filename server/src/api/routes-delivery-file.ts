import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { deliveryFileRef, type DeliveryFileRef } from '@pegas/contracts';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { EXIT, visit } from 'unist-util-visit';
import type { PegasConfig } from '../config.js';
import { maxDeliveryFileBytes, validateDeliveryImageBytes } from '../domain/delivery-image.js';
import { HttpError } from '../domain/errors.js';
import { decodeRouteParam } from './http-utils.js';
import type { ServerDeps } from './server.js';

function unavailable(): HttpError {
  return new HttpError(404, 'delivery_file_unavailable', '找不到可预览的交付文件，文件可能已移动或超出预览范围。');
}

function hasReference(markdown: string, path: string): boolean {
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  let direct = false;
  visit(fromMarkdown(markdown), (node) => {
    if ((node.type === 'inlineCode' && deliveryFileRef(node.value, 'literal')?.path === path) ||
        ((node.type === 'link' || node.type === 'image') && deliveryFileRef(node.url)?.path === path)) {
      direct = true;
      return EXIT;
    }
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === 'linkReference' || node.type === 'imageReference') references.add(node.identifier);
  });
  return direct || [...references].some((id) => deliveryFileRef(definitions.get(id) ?? '')?.path === path);
}

function isVisibleChild(base: string, path: string): boolean {
  const local = relative(base, path);
  return Boolean(local) && !isAbsolute(local) && local.split(sep).every((part) => !part.startsWith('.'));
}

async function readDeliveryFile(workDir: string, config: PegasConfig, ref: DeliveryFileRef): Promise<Buffer> {
  try {
    const requested = ref.path.startsWith('~/') ? resolve(homedir(), ref.path.slice(2)) : resolve(workDir, ref.path);
    const [base, home, actual] = await Promise.all([realpath(workDir), realpath(config.homeDir), realpath(requested)]);
    const actualRef = deliveryFileRef(actual, 'literal');
    if (
      (!isVisibleChild(workDir, requested) && !isVisibleChild(base, requested))
      || !isVisibleChild(base, actual)
      || !actualRef
      || actualRef.kind !== ref.kind
      || (ref.kind === 'image' && actualRef.kind === 'image' && actualRef.imageMime !== ref.imageMime)
    ) {
      throw unavailable();
    }
    const underHome = relative(home, actual);
    if (!isAbsolute(underHome) && !underHome.startsWith('..' + sep)) {
      // Legacy general runs write reports directly into PEGAS_HOME. The only
      // scoped subdirectories eligible here are Run worktrees.
      if (underHome.includes(sep)) {
        const worktrees = await realpath(config.worktreesDir);
        if (!isVisibleChild(worktrees, base)) throw unavailable();
      } else if (!/\.(?:md|markdown|txt|csv|tsv|png|jpe?g|webp|gif|svg)$/i.test(underHome)) {
        throw unavailable();
      }
    }

    const maxBytes = maxDeliveryFileBytes(ref);
    const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw unavailable();
      const current = await stat(actual);
      if (await realpath(actual) !== actual || current.ino !== info.ino || current.dev !== info.dev) throw unavailable();
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const payload = bytes.subarray(0, offset);
      if (ref.kind === 'image' && !validateDeliveryImageBytes(payload, ref.imageMime)) throw unavailable();
      return payload;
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
  const ref = deliveryFileRef(url.searchParams.get('path') ?? '', 'literal');
  const event = deps.tasks.getTimelineEventById(eventId);
  if (!ref || event?.kind !== 'delivery_card' || !event.taskId || !event.runId || !hasReference(event.content, ref.path)) {
    throw unavailable();
  }
  const run = deps.tasks.listRunsByTask(event.taskId).find((item) => item.id === event.runId);
  if (!run?.worktreePath || run.status !== 'succeeded') throw unavailable();
  const taskId = event.taskId;
  const isCurrent = () => !deps.config.piRpcBinary || deps.tasks.getTask(taskId)?.activeRunId === run.id;
  if (!isCurrent()) throw unavailable();
  const bytes = await readDeliveryFile(run.worktreePath, deps.config, ref);
  if (!isCurrent()) throw unavailable();
  const headers: Record<string, string> = {
    'content-type': ref.kind === 'image' ? ref.imageMime : 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (ref.kind === 'image' && ref.imageMime === 'image/svg+xml') {
    headers['content-security-policy'] = "sandbox; default-src 'none'";
    headers['content-disposition'] = 'attachment';
  }
  res.writeHead(200, headers);
  res.end(bytes);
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
