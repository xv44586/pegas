import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { BridgeHandbackInputSchema, ScheduleFollowUpToolInputSchema, type BridgeHandbackInput } from '@pegas/contracts';
import type { MemoryRepository } from '../storage/repositories/memory-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

interface RunCapability {
  runId: string;
  projectId: string | null;
  taskId: string | null;
  secret: string;
  filePath: string;
}

export interface LocalBridgeHandlers {
  onHandback?: (input: BridgeHandbackInput, runId: string) => Promise<unknown>;
  onScheduleFollowUp?: (input: { taskId: string | null; delaySeconds: number; prompt: string; priority: 'urgent' | 'normal' | 'digest' | 'silent' }, runId: string) => unknown;
}

const MAX_BRIDGE_BODY_BYTES = 1024 * 1024;

export function isStaleSocketError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ECONNREFUSED' || code === 'ENOENT';
}

function probeExistingSocket(socketPath: string): Promise<'active' | 'stale' | NodeJS.ErrnoException> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      const timeoutErr = new Error(`Timed out probing Local Bridge socket: ${socketPath}`) as NodeJS.ErrnoException;
      timeoutErr.code = 'ETIMEDOUT';
      resolve(timeoutErr);
    }, 1500);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve('active');
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(isStaleSocketError(err) ? 'stale' : err);
    });
  });
}

export class LocalBridgeServer {
  #server: Server | null = null;
  readonly #caps = new Map<string, RunCapability>();
  readonly #steerQueues = new Map<string, string[]>();
  #handlers: LocalBridgeHandlers = {};

  constructor(
    private readonly socketPath: string,
    private readonly tmpDir: string,
    private readonly memories: MemoryRepository,
    private readonly tasks: TaskRepository,
    handlers?: LocalBridgeHandlers,
  ) {
    if (handlers) this.#handlers = handlers;
  }

  setHandlers(handlers: LocalBridgeHandlers): void {
    this.#handlers = { ...this.#handlers, ...handlers };
  }

  enqueueSteer(taskId: string, instruction: string): void {
    const list = this.#steerQueues.get(taskId) ?? [];
    list.push(instruction);
    this.#steerQueues.set(taskId, list);
  }

  pollSteers(taskId: string): string[] {
    const list = this.#steerQueues.get(taskId) ?? [];
    this.#steerQueues.delete(taskId);
    return list;
  }

  issueCapability(runId: string, projectId: string | null, taskId: string | null = null): string {
    const secret = randomBytes(24).toString('hex');
    const filePath = join(this.tmpDir, `cap-${runId}.json`);
    writeFileSync(filePath, JSON.stringify({ socketPath: this.socketPath, runId, taskId, secret }), { mode: 0o600 });
    this.#caps.set(secret, { runId, projectId, taskId, secret, filePath });
    return filePath;
  }

  revokeCapability(runId: string): void {
    const affectedTaskIds = new Set<string>();
    for (const [secret, cap] of this.#caps.entries()) {
      if (cap.runId === runId) {
        this.#caps.delete(secret);
        if (cap.taskId) affectedTaskIds.add(cap.taskId);
        if (existsSync(cap.filePath)) unlinkSync(cap.filePath);
      }
    }
    for (const taskId of affectedTaskIds) {
      let hasOtherActiveRun = false;
      for (const remaining of this.#caps.values()) {
        if (remaining.taskId === taskId) {
          hasOtherActiveRun = true;
          break;
        }
      }
      if (!hasOtherActiveRun) {
        this.#steerQueues.delete(taskId);
      }
    }
  }

  async start(): Promise<void> {
    const socketDir = dirname(this.socketPath);
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(socketDir, 0o700);
    } catch {
      // Best effort on platforms that restrict chmod on existing directories
    }
    if (existsSync(this.socketPath)) {
      const state = await probeExistingSocket(this.socketPath);
      if (state === 'active') {
        throw new Error(`Pegas service already owns Local Bridge socket: ${this.socketPath}`);
      }
      if (state !== 'stale') {
        throw new Error(`Cannot safely verify Local Bridge socket (${state.code ?? 'UNKNOWN'}): ${this.socketPath}`);
      }
      try {
        unlinkSync(this.socketPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err;
      }
    }
    this.#server = createServer(async (req, res) => {
      try {
        const secret = String(req.headers['x-pegas-cap'] ?? '');
        const cap = this.#caps.get(secret);
        if (!cap) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          total += (chunk as Buffer).length;
          if (total > MAX_BRIDGE_BODY_BYTES) {
            res.writeHead(413, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'payload_too_large' }));
            req.destroy();
            return;
          }
          chunks.push(chunk as Buffer);
        }
        let body: Record<string, unknown> = {};
        if (chunks.length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid_json' }));
              return;
            }
            body = parsed as Record<string, unknown>;
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_json' }));
            return;
          }
        }
        const parsedUrl = new URL(req.url ?? '/', 'http://localhost');

        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/search-memory') {
          const items = this.memories.searchActive(String(body.query ?? ''), cap.projectId, 5);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ items }));
          return;
        }
        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/search-tasks') {
          const items = this.tasks.listCompletedTasksByProject(cap.projectId, cap.taskId, 20);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ items }));
          return;
        }
        if (req.method === 'GET' && parsedUrl.pathname === '/bridge/poll-steer') {
          const targetTaskId = parsedUrl.searchParams.get('taskId') ?? cap.taskId ?? '';
          if (!cap.taskId || targetTaskId !== cap.taskId) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'forbidden_task_scope' }));
            return;
          }
          const items = this.pollSteers(cap.taskId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ items }));
          return;
        }
        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/schedule-followup') {
          const parsed = ScheduleFollowUpToolInputSchema.safeParse(body);
          if (!parsed.success) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid follow-up input' }));
            return;
          }
          const targetTaskId = parsed.data.taskId ?? cap.taskId;
          if (!cap.taskId || targetTaskId !== cap.taskId) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'forbidden_task_scope' }));
            return;
          }
          const input = { ...parsed.data, taskId: cap.taskId };
          const result = this.#handlers.onScheduleFollowUp?.(input, cap.runId) ?? { scheduled: false };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/handback') {
          const parsed = BridgeHandbackInputSchema.safeParse(body);
          if (!parsed.success) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid handback payload' }));
            return;
          }
          const targetTaskId = parsed.data.taskId;
          if (!cap.taskId || targetTaskId !== cap.taskId) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'forbidden_task_scope' }));
            return;
          }
          if (!this.#handlers.onHandback) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'handback_handler_unavailable' }));
            return;
          }
          const result = await this.#handlers.onHandback(parsed.data, cap.runId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'bridge_error', message: err instanceof Error ? err.message : String(err) }));
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      const server = this.#server!;
      const onError = (err: Error) => reject(err);
      server.once('error', onError);
      server.listen(this.socketPath, () => {
        server.off('error', onError);
        resolve();
      });
    });
    try {
      chmodSync(this.socketPath, 0o600);
    } catch {
      // Best effort on platforms that ignore chmod on sockets
    }
  }

  async close(): Promise<void> {
    for (const cap of this.#caps.values()) {
      if (existsSync(cap.filePath)) unlinkSync(cap.filePath);
    }
    this.#caps.clear();
    this.#steerQueues.clear();
    if (!this.#server) return;
    await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
  }
}
