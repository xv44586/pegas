import { randomBytes } from 'node:crypto';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import type { MemoryRepository } from '../storage/repositories/memory-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

interface RunCapability {
  runId: string;
  projectId: string | null;
  secret: string;
  filePath: string;
}

export class LocalBridgeServer {
  #server: Server | null = null;
  readonly #caps = new Map<string, RunCapability>();

  constructor(
    private readonly socketPath: string,
    private readonly tmpDir: string,
    private readonly memories: MemoryRepository,
    private readonly tasks: TaskRepository,
  ) {}

  issueCapability(runId: string, projectId: string | null): string {
    const secret = randomBytes(24).toString('hex');
    const filePath = join(this.tmpDir, `cap-${runId}.json`);
    writeFileSync(filePath, JSON.stringify({ socketPath: this.socketPath, runId, secret }), { mode: 0o600 });
    this.#caps.set(secret, { runId, projectId, secret, filePath });
    return filePath;
  }

  revokeCapability(runId: string): void {
    for (const [secret, cap] of this.#caps.entries()) {
      if (cap.runId === runId) {
        this.#caps.delete(secret);
        if (existsSync(cap.filePath)) unlinkSync(cap.filePath);
      }
    }
  }

  async start(): Promise<void> {
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
    this.#server = createServer(async (req, res) => {
      const secret = String(req.headers['x-pegas-cap'] ?? '');
      const cap = this.#caps.get(secret);
      if (!cap) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf-8')) : {};

      if (req.method === 'POST' && req.url === '/bridge/search-memory') {
        const items = this.memories.searchActive(String(body.query ?? ''), cap.projectId, 5);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items }));
        return;
      }
      if (req.method === 'POST' && req.url === '/bridge/search-tasks') {
        const items = this.tasks.listTasks(20).filter((t) => t.status === 'completed');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise<void>((resolve) => this.#server!.listen(this.socketPath, resolve));
  }

  async close(): Promise<void> {
    for (const cap of this.#caps.values()) {
      if (existsSync(cap.filePath)) unlinkSync(cap.filePath);
    }
    this.#caps.clear();
    if (!this.#server) return;
    await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
  }
}
