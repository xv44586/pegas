import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ManagedMcpStdio } from './managed-stdio.js';
import type { ExternalMcpServer } from './external-mcp-registry.js';

const responseLimit = 1024 * 1024;

function boundedFetch(expected: URL): FetchLike {
  return async (input, init) => {
    if (new URL(input).href !== expected.href) throw new Error('MCP attempted to leave its registered endpoint.');
    const response = await fetch(input, { ...init, redirect: 'error' });
    if (!response.body) return response;
    let size = 0;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > responseLimit) {
          controller.error(new Error('MCP response exceeds the size limit.'));
          return;
        }
        controller.enqueue(chunk);
      },
    }));
    return new Response(body, { headers: response.headers, status: response.status, statusText: response.statusText });
  };
}

interface ExternalConnection {
  runId: string;
  abort: AbortController;
  transport: Transport;
  client: Client;
  ready: Promise<void>;
  pending: number;
  idle?: NodeJS.Timeout;
  retiring?: Promise<void>;
}

type McpCallResult = { ok: true; content: string } | { ok: false; state: 'unavailable' | 'failed' | 'unknown' };

export class ExternalMcpManager {
  readonly #connections = new Map<string, ExternalConnection>();
  readonly #retryAfter = new Map<string, number>();
  #closed = false;

  #open(key: string, runId: string, server: ExternalMcpServer) {
    const config = server.transport;
    const transport = config.kind === 'stdio'
      ? new ManagedMcpStdio(config.command, config.args)
      : new StreamableHTTPClientTransport(config.url, {
        fetch: boundedFetch(config.url),
        redirectPolicy: 'follow',
        reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
      });
    const client = new Client({ name: 'Pegas', version: '3.0.0' });
    const abort = new AbortController();
    const ready = client.connect(transport, { timeout: 4500, signal: abort.signal });
    const connection: ExternalConnection = { runId, abort, transport, client, ready, pending: 0 };
    client.onclose = () => {
      if (this.#connections.get(key) !== connection || connection.retiring) return;
      void this.#retire(key, connection).catch(() => console.warn('Could not confirm that an external MCP process stopped.'));
    };
    return connection;
  }

  #retire(key: string, connection: ExternalConnection) {
    clearTimeout(connection.idle);
    connection.retiring ??= Promise.resolve().then(() => connection.transport.close()).then(() => {
      if (this.#connections.get(key) === connection) this.#connections.delete(key);
    });
    connection.abort.abort();
    return connection.retiring;
  }

  async call(runId: string, server: ExternalMcpServer, tool: string, args: Record<string, unknown>,
    signal: AbortSignal, assertCurrent: () => void): Promise<McpCallResult> {
    const key = `${runId}/${server.id}`;
    let connection = this.#connections.get(key);
    try {
      if (this.#closed || connection?.retiring || (this.#retryAfter.get(server.id) ?? 0) > Date.now()) return { ok: false, state: 'unavailable' };
      signal.throwIfAborted();
      assertCurrent();
      if (!connection) {
        connection = this.#open(key, runId, server);
        this.#connections.set(key, connection);
      }
    } catch {
      return { ok: false, state: 'unavailable' };
    }

    const client = connection;
    clearTimeout(client.idle);
    client.pending++;
    let connected = false;
    let sent = false;
    try {
      const requestSignal = AbortSignal.any([signal, client.abort.signal]);
      await client.ready;
      connected = true;
      requestSignal.throwIfAborted();
      assertCurrent();
      sent = true;
      const response = CallToolResultSchema.parse(await client.client.callTool({ name: tool, arguments: args }, CallToolResultSchema,
        { timeout: 25_000, signal: requestSignal }));
      if (response.isError) return { ok: false, state: 'failed' };
      const content = response.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
      return { ok: true, content: content.slice(0, 12_000) };
    } catch {
      if (server.transport.kind === 'streamable_http' && !this.#closed && !signal.aborted && (!connected || sent)) {
        this.#retryAfter.set(server.id, Date.now() + 5_000);
      }
      await this.#retire(key, client).catch(() => console.warn('Could not confirm that an external MCP process stopped.'));
      return { ok: false, state: sent ? 'unknown' : 'unavailable' };
    } finally {
      client.pending--;
      if (client.pending === 0 && !client.retiring) {
        client.idle = setTimeout(() => { void this.#retire(key, client).catch(() => console.warn('Could not confirm that an external MCP process stopped.')); }, server.config.idleTimeoutSec * 1000).unref();
      }
    }
  }

  hasRun(runId: string) { return [...this.#connections.values()].some((connection) => connection.runId === runId); }

  closeRun(runId: string) {
    return Promise.allSettled([...this.#connections].filter(([, connection]) => connection.runId === runId)
      .map(([key, connection]) => this.#retire(key, connection)));
  }

  close() {
    this.#closed = true;
    return Promise.allSettled([...this.#connections].map(([key, connection]) => this.#retire(key, connection)));
  }
}
