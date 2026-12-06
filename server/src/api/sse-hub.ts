import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { SseMessage } from '@pegas/contracts';

export interface OpsLogRecord {
  seq: number;
  level: 'info' | 'warn' | 'error';
  source: string;
  summary: string;
  taskId: string | null;
  at: string;
}

export interface SseHubOptions {
  maxClients?: number;
  maxConsecutiveBackpressure?: number;
  keepaliveIntervalMs?: number;
}

interface SseClientState {
  backpressureCount: number;
  onClose: () => void;
  onError: () => void;
  onDrain: () => void;
}

export class SseHub {
  readonly #clients = new Map<ServerResponse, SseClientState>();
  readonly #maxClients: number;
  readonly #maxConsecutiveBackpressure: number;
  readonly #keepaliveIntervalMs: number;
  readonly bootId = randomUUID().slice(0, 8);
  #seq = 0;
  #opsLogs: OpsLogRecord[] = [];
  #keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: SseHubOptions) {
    this.#maxClients = options?.maxClients ?? 64;
    this.#maxConsecutiveBackpressure = options?.maxConsecutiveBackpressure ?? 3;
    this.#keepaliveIntervalMs = options?.keepaliveIntervalMs ?? 30_000;
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  get currentSeq(): number {
    return this.#seq;
  }

  getRecentLogs(limit = 40): OpsLogRecord[] {
    const cap = Math.max(1, Math.min(40, limit));
    return this.#opsLogs.slice(0, cap);
  }

  recordLog(level: 'info' | 'warn' | 'error', source: string, summary: string, taskId: string | null = null): number {
    const at = new Date().toISOString();
    return this.broadcast({ type: 'ops_log', level, source, summary, taskId, at });
  }

  add(res: ServerResponse): boolean {
    if (this.#clients.size >= this.#maxClients) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'too_many_sse_clients', message: 'SSE client connection limit reached.' }));
      return false;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });

    const onClose = () => this.#removeClient(res, false);
    const onError = () => this.#removeClient(res, true);
    const state: SseClientState = {
      backpressureCount: 0,
      onClose,
      onError,
      onDrain: () => {
        state.backpressureCount = 0;
      },
    };
    this.#clients.set(res, state);
    res.on('close', onClose);
    res.on('error', onError);
    res.on('drain', state.onDrain);
    this.#ensureKeepalive();

    try {
      const ok = res.write(`data: ${JSON.stringify({ type: 'heartbeat', at: new Date().toISOString() })}\n\n`);
      if (!ok) {
        state.backpressureCount += 1;
      }
    } catch {
      this.#removeClient(res, true);
      return false;
    }
    return true;
  }

  broadcast(message: SseMessage): number {
    const seq = ++this.#seq;
    const payload: SseMessage = { ...message, seq };
    this.#captureLog(payload, seq);
    const frame = `id: ${seq}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const [client, state] of Array.from(this.#clients.entries())) {
      if (client.writableEnded || client.destroyed) {
        this.#removeClient(client, false);
        continue;
      }
      try {
        const ok = client.write(frame);
        if (!ok) {
          state.backpressureCount += 1;
          if (state.backpressureCount >= this.#maxConsecutiveBackpressure) {
            this.#removeClient(client, true);
          }
        } else {
          state.backpressureCount = 0;
        }
      } catch {
        this.#removeClient(client, true);
      }
    }
    return seq;
  }

  closeAll(): void {
    this.#stopKeepalive();
    for (const [client] of Array.from(this.#clients.entries())) {
      this.#removeClient(client, false);
      try {
        if (!client.writableEnded && !client.destroyed) {
          client.end();
        }
      } catch {
        try {
          if (!client.destroyed) client.destroy();
        } catch {
          // ignore destroy errors
        }
      }
    }
  }

  #removeClient(res: ServerResponse, destroy: boolean): void {
    const state = this.#clients.get(res);
    if (!state) return;
    this.#clients.delete(res);
    res.off('close', state.onClose);
    res.off('error', state.onError);
    res.off('drain', state.onDrain);
    if (destroy) {
      try {
        if (!res.destroyed) res.destroy();
      } catch {
        // ignore destroy errors
      }
    }
    if (this.#clients.size === 0) {
      this.#stopKeepalive();
    }
  }

  #ensureKeepalive(): void {
    if (this.#keepaliveTimer || this.#keepaliveIntervalMs <= 0) return;
    this.#keepaliveTimer = setInterval(() => {
      if (this.#clients.size === 0) {
        this.#stopKeepalive();
        return;
      }
      for (const [client, state] of Array.from(this.#clients.entries())) {
        if (client.writableEnded || client.destroyed) {
          this.#removeClient(client, false);
          continue;
        }
        try {
          const ok = client.write(': keepalive\n\n');
          if (!ok) {
            state.backpressureCount += 1;
            if (state.backpressureCount >= this.#maxConsecutiveBackpressure) {
              this.#removeClient(client, true);
            }
          } else {
            state.backpressureCount = 0;
          }
        } catch {
          this.#removeClient(client, true);
        }
      }
    }, this.#keepaliveIntervalMs);
    this.#keepaliveTimer.unref?.();
  }

  #stopKeepalive(): void {
    if (this.#keepaliveTimer) {
      clearInterval(this.#keepaliveTimer);
      this.#keepaliveTimer = null;
    }
  }

  #captureLog(msg: SseMessage, seq: number): void {
    let rec: OpsLogRecord | null = null;
    if (msg.type === 'ops_log') {
      rec = { seq, level: msg.level ?? 'info', source: msg.source, summary: msg.summary, taskId: msg.taskId ?? null, at: msg.at };
    } else if (msg.type === 'task_updated') {
      rec = { seq, level: msg.status === 'failed' ? 'warn' : 'info', source: 'task', summary: `${msg.taskId.slice(0, 8)} → ${msg.status}`, taskId: msg.taskId, at: new Date().toISOString() };
    } else if (msg.type === 'approval_requested') {
      rec = { seq, level: 'warn', source: 'approval', summary: msg.summary || '待审批', taskId: msg.taskId, at: new Date().toISOString() };
    } else if (msg.type === 'run_tool' && msg.taskId) {
      rec = { seq, level: 'info', source: 'tool', summary: `${msg.toolName} (${msg.phase})`, taskId: msg.taskId, at: new Date().toISOString() };
    }
    if (rec) {
      this.#opsLogs.unshift(rec);
      if (this.#opsLogs.length > 40) this.#opsLogs.length = 40;
    }
  }
}
