import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ManagedMcpStdio } from './managed-stdio.js';
import type { ExternalMcpServer } from './external-mcp-registry.js';
import { playwrightPageUrl } from './playwright-page-policy.js';
import { PlaywrightRuntime } from './playwright-runtime.js';
import { PlaywrightTransport } from './playwright-transport.js';
import { BrowserProfileBusy, type PlaywrightProfile } from './playwright-profile.js';
import { readSignedInPage } from './playwright-signed-in-read.js';
import { processGroupExists } from '../executor/process-group.js';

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
  browser: boolean;
  stopFailed?: boolean;
  abort: AbortController;
  transport: Transport;
  client: Client;
  ready: Promise<void>;
  pending: number;
  idle?: NodeJS.Timeout;
  retiring?: Promise<void>;
}

type McpCallResult = { ok: true; content: string } | { ok: false; state: 'unavailable' | 'failed' | 'unknown'
  | 'browser_install_required' | 'browser_profile_busy' | 'browser_profile_unreadable' };

export class ExternalMcpClient extends Client {
  override async close() {
    try {
      await super.close();
    } catch {
      // The SDK also closes after a failed handshake without awaiting the result.
      // ExternalMcpManager awaits the transport directly and retains an unconfirmed connection.
    }
  }
}

export class ExternalMcpManager {
  readonly #connections = new Map<string, ExternalConnection>();
  readonly #retryAfter = new Map<string, number>();
  #closed = false;
  #paused = false;

  constructor(private readonly browser?: PlaywrightRuntime, private readonly browserProfile?: PlaywrightProfile) {}

  pauseForEmergencyStop() { this.#paused = true; }

  resumeAfterEmergencyStop() { this.#paused = false; }

  processGroups() {
    const groups = [...this.#connections.values()].flatMap(({ transport }) =>
      transport instanceof PlaywrightTransport ? transport.processGroups()
        : transport instanceof ManagedMcpStdio ? [transport.pgid] : []);
    if (this.browser?.installing) groups.push(undefined);
    return [...groups, ...(this.browserProfile?.processGroups() ?? [])];
  }

  async confirmStoppedForRecovery() {
    if (this.processGroups().some(pid => !pid || processGroupExists(pid))) throw new Error('There may still be a live external process.');
    await this.browserProfile?.confirmStoppedForRecovery();
    for (const [key, connection] of this.#connections) {
      if (!connection.retiring) throw new Error('An external connection is still open.');
      this.#connections.delete(key);
    }
  }

  async stopForEmergency() {
    const stopped = await Promise.allSettled([
      ...[...this.#connections].map(([key, connection]) => this.#retire(key, connection)),
      this.browserProfile?.stopForEmergency(), this.browser?.cancelInstallation(),
    ]);
    if (stopped.some(result => result.status === 'rejected')) throw new Error('Could not confirm that every external tool stopped.');
  }

  #open(key: string, runId: string, server: ExternalMcpServer) {
    const config = server.transport;
    let transport: Transport;
    if (config.kind === 'playwright') {
      if (!this.browser) throw new Error('Playwright is unavailable.');
      transport = new PlaywrightTransport(this.browser, config.pages);
    } else if (config.kind === 'stdio') {
      transport = new ManagedMcpStdio(config.command, config.args);
    } else if (config.kind === 'streamable_http') {
      transport = new StreamableHTTPClientTransport(config.url, {
        fetch: boundedFetch(config.url),
        redirectPolicy: 'follow',
        reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
      });
    } else throw new Error('This browser must use the managed profile.');
    const client = new ExternalMcpClient({ name: 'Pegas', version: '3.0.0' });
    const abort = new AbortController();
    let ready = client.connect(transport, { timeout: 4500, signal: abort.signal });
    if (config.kind === 'playwright') {
      let deadline: NodeJS.Timeout;
      const timeout = new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error('Playwright MCP startup timed out.')), 4500).unref();
      });
      ready = Promise.race([ready, timeout]).finally(() => clearTimeout(deadline));
    }
    const connection: ExternalConnection = { runId, browser: config.kind === 'playwright', abort, transport, client, ready, pending: 0 };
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
    }).catch(error => {
      connection.stopFailed = true;
      throw error;
    });
    connection.abort.abort();
    return connection.retiring;
  }

  async call(runId: string, server: ExternalMcpServer, tool: string, args: Record<string, unknown>,
    signal: AbortSignal, assertCurrent: () => void): Promise<McpCallResult> {
    if (this.#paused) return { ok: false, state: 'unavailable' };
    const browserCall = server.transport.kind === 'playwright';
    if (server.transport.kind === 'playwright' || server.transport.kind === 'playwright_profile') {
      const url = typeof args.url === 'string' && playwrightPageUrl(args.url);
      if (tool !== 'read_page' || Object.keys(args).length !== 1 || !url || !server.transport.pages.includes(url.href)) {
        return { ok: false, state: 'failed' };
      }
      if (!this.browser) return { ok: false, state: 'browser_install_required' };
      try {
        await this.browser.executable();
      } catch {
        return { ok: false, state: 'browser_install_required' };
      }
      if (server.transport.kind === 'playwright_profile') {
        if (this.#closed || this.#paused || !this.browserProfile?.supported) return { ok: false, state: 'unavailable' };
        const pages = server.transport.pages;
        try {
          signal.throwIfAborted();
          assertCurrent();
          const content = await this.browserProfile.use(runId, signal, (context, active) => {
            assertCurrent();
            return readSignedInPage(context, url.href, pages, active);
          });
          assertCurrent();
          return { ok: true, content };
        } catch (error) {
          return { ok: false, state: error instanceof BrowserProfileBusy ? 'browser_profile_busy' : 'browser_profile_unreadable' };
        }
      }
      if ([...this.#connections.values()].some(connection => connection.browser && connection.stopFailed)) {
        return { ok: false, state: 'unknown' };
      }
      tool = 'browser_navigate';
      args = { url: url.href };
    }
    const key = `${runId}/${server.id}`;
    let connection = this.#connections.get(key);
    try {
      if (this.#closed || this.#paused || connection?.retiring || (browserCall && connection?.pending)
          || (this.#retryAfter.get(server.id) ?? 0) > Date.now()) return { ok: false, state: 'unavailable' };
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
      const options = { timeout: 25_000, signal: requestSignal };
      let response = CallToolResultSchema.parse(await client.client.callTool({ name: tool, arguments: args }, CallToolResultSchema, options));
      if (browserCall && !response.isError) {
        requestSignal.throwIfAborted();
        assertCurrent();
        response = CallToolResultSchema.parse(
          await client.client.callTool({ name: 'browser_snapshot', arguments: {} }, CallToolResultSchema, options),
        );
      }
      if (response.isError) return { ok: false, state: 'failed' };
      const content = response.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
      return { ok: true, content: content.slice(0, 12_000) };
    } catch {
      if (server.transport.kind === 'streamable_http' && !this.#closed && !signal.aborted && (!connected || sent)) {
        this.#retryAfter.set(server.id, Date.now() + 5_000);
      }
      const retire = this.#retire(key, client).catch(() => console.warn('Could not confirm that an external MCP process stopped.'));
      if (!browserCall || connected) await retire;
      return { ok: false, state: sent ? 'unknown' : 'unavailable' };
    } finally {
      client.pending--;
      if (client.pending === 0 && !client.retiring) {
        client.idle = setTimeout(() => { void this.#retire(key, client).catch(() => console.warn('Could not confirm that an external MCP process stopped.')); }, server.config.idleTimeoutSec * 1000).unref();
      }
    }
  }

  hasRun(runId: string) {
    return this.browserProfile?.ownsRun(runId) || [...this.#connections.values()].some((connection) => connection.runId === runId);
  }

  closeRun(runId: string) {
    const pending = [...this.#connections].filter(([, connection]) => connection.runId === runId)
      .map(([key, connection]) => this.#retire(key, connection));
    if (this.browserProfile?.ownsRun(runId)) {
      const stop = this.browserProfile.closeRun(runId);
      if (stop) pending.push(stop);
    }
    return Promise.allSettled(pending);
  }

  close() {
    this.#closed = true;
    const pending = [...this.#connections].map(([key, connection]) => this.#retire(key, connection));
    const profile = this.browserProfile?.close();
    if (profile) pending.push(profile);
    const installer = this.browser?.cancelInstallation();
    if (installer) pending.push(installer);
    return Promise.allSettled(pending);
  }
}
