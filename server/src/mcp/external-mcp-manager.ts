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
import type { CuaResult, CuaService } from './cua-service.js';
import { ExternalMcpClient } from './mcp-client.js';
import { preparePlaywrightForm, submitPlaywrightForm, type BrowserFormProof } from './playwright-form-submit.js';
import type { RegisteredBrowserForm } from './playwright-form-config.js';
import { toolStartupMs, waitForToolOperation } from './tool-operation.js';
export { ExternalMcpClient } from './mcp-client.js';

const responseLimit = 1024 * 1024;

function boundedFetch(expected: URL): FetchLike {
  return async (input, init) => {
    if (new URL(input).href !== expected.href) throw new Error('MCP attempted to leave its registered endpoint.');
    const signal = init?.method === 'DELETE'
      ? AbortSignal.any([AbortSignal.timeout(750), ...(init.signal ? [init.signal] : [])]) : init?.signal;
    const response = await fetch(input, { ...init, redirect: 'error', signal });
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
  client: ExternalMcpClient;
  ready: Promise<void>;
  pending: number;
  idle?: NodeJS.Timeout;
  retiring?: Promise<void>;
}

type McpCallResult = CuaResult | { ok: false; state: 'unavailable'
  | 'browser_install_required' | 'browser_profile_busy' | 'browser_profile_unreadable' };

export class ExternalMcpManager {
  readonly #connections = new Map<string, ExternalConnection>();
  readonly #retryAfter = new Map<string, number>();
  #closed = false;
  #paused = false;

  constructor(private readonly browser?: PlaywrightRuntime, private readonly browserProfile?: PlaywrightProfile,
    private readonly cua?: CuaService) {}

  pauseForEmergencyStop() {
    this.#paused = true;
    this.cua?.pauseForEmergencyStop();
  }

  resumeAfterEmergencyStop() {
    this.cua?.resumeAfterEmergencyStop();
    this.#paused = false;
  }

  processGroups() {
    const groups = [...this.#connections.values()].flatMap(({ transport }) =>
      transport instanceof PlaywrightTransport ? transport.processGroups()
        : transport instanceof ManagedMcpStdio && !transport.exitConfirmed ? [transport.pgid] : []);
    if (this.browser?.installing) groups.push(undefined);
    return [...groups, ...(this.browserProfile?.processGroups() ?? []), ...(this.cua?.processGroups() ?? [])];
  }

  async confirmStoppedForRecovery() {
    if (this.#paused) await this.cua?.recoverOrphan();
    if (this.processGroups().some(pid => !pid || processGroupExists(pid))) throw new Error('There may still be a live external process.');
    await this.browserProfile?.confirmStoppedForRecovery();
    await this.cua?.stopForEmergency();
    for (const [key, connection] of this.#connections) {
      if (!connection.abort.signal.aborted) throw new Error('An external connection is still open.');
      await this.#retire(key, connection);
    }
  }

  async stopForEmergency() {
    this.pauseForEmergencyStop();
    const stopped = await Promise.allSettled([
      ...[...this.#connections].map(([key, connection]) => this.#retire(key, connection)),
      this.browserProfile?.stopForEmergency(), this.browser?.cancelInstallation(),
      this.cua?.stopForEmergency(),
    ]);
    if (stopped.some(result => result.status === 'rejected')) throw new Error('Could not confirm that every external tool stopped.');
  }

  #open(key: string, runId: string, server: ExternalMcpServer, startupDeadline = AbortSignal.timeout(toolStartupMs)) {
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
    const startup = AbortSignal.any([abort.signal, startupDeadline]);
    const ready = waitForToolOperation(client.connect(transport, { timeout: toolStartupMs, signal: startup }), startup);
    const connection: ExternalConnection = { runId, browser: config.kind === 'playwright', abort, transport, client, ready, pending: 0 };
    client.onclose = () => {
      if (this.#connections.get(key) !== connection || connection.retiring) return;
      void this.#retire(key, connection).catch(() => console.warn('Could not confirm that an external MCP process stopped.'));
    };
    return connection;
  }

  #retire(key: string, connection: ExternalConnection, idle = false) {
    clearTimeout(connection.idle);
    connection.retiring ??= Promise.resolve().then(async () => {
      if (idle && connection.transport instanceof StreamableHTTPClientTransport) {
        await connection.transport.terminateSession().catch(() => {
          // A remote endpoint can decline or fail to end its session. Always release the local connection.
        });
      }
      await connection.transport.close();
    }).then(() => {
      if (this.#connections.get(key) === connection) this.#connections.delete(key);
    }).catch(error => {
      connection.stopFailed = true;
      connection.retiring = undefined;
      throw error;
    });
    connection.abort.abort();
    return connection.retiring;
  }

  #formProfile(assertCurrent: () => void) {
    assertCurrent();
    if (this.#closed || this.#paused || !this.browserProfile?.supported) throw new Error('The managed browser profile is unavailable.');
    return this.browserProfile;
  }

  prepareBrowserForm(runId: string, form: RegisteredBrowserForm, fields: Record<string, string>, signal: AbortSignal, assertCurrent: () => void) {
    const profile = this.#formProfile(assertCurrent);
    const desktopGeneration = profile.desktopGeneration;
    return profile.use(runId, signal, async (context, active) => {
      assertCurrent();
      return { ...await preparePlaywrightForm(context, form, fields, active, profile.submissionProofKey, assertCurrent), desktopGeneration };
    });
  }

  submitBrowserForm(runId: string, form: RegisteredBrowserForm, fields: Record<string, string>, proof: BrowserFormProof, signal: AbortSignal,
    assertCurrent: () => void, beforeDispatch: () => void, confirmed: (result: string) => void) {
    const profile = this.#formProfile(assertCurrent);
    const checkSession = () => {
      assertCurrent();
      if (profile.desktopGeneration !== proof.desktopGeneration) throw new Error('The desktop browser session changed.');
    };
    checkSession();
    return profile.use(runId, signal, (context, active) => {
      checkSession();
      return submitPlaywrightForm(context, form, fields, proof, active, () => {
        checkSession();
        beforeDispatch();
      }, confirmed, profile.submissionProofKey, checkSession);
    });
  }

  async call(runId: string, server: ExternalMcpServer, tool: string, args: Record<string, unknown>,
    signal: AbortSignal, assertCurrent: () => void, mayControlCua = () => false, taskId?: string, beforeDispatch?: () => void): Promise<McpCallResult> {
    if (this.#paused) return { ok: false, state: 'unavailable' };
    if (server.transport.kind === 'cua') {
      if (this.#closed || !this.cua || !taskId) return { ok: false, state: 'cua_unavailable' };
      return this.cua.call(runId, server.transport.config, tool, args, signal, assertCurrent, mayControlCua, taskId);
    }
    const browserCall = server.transport.kind === 'playwright';
    let browserStartup: AbortSignal | undefined;
    if (server.transport.kind === 'playwright' || server.transport.kind === 'playwright_profile') {
      const url = typeof args.url === 'string' && playwrightPageUrl(args.url);
      if (tool !== 'read_page' || Object.keys(args).length !== 1 || !url || !server.transport.pages.includes(url.href)) {
        return { ok: false, state: 'failed' };
      }
      if (!this.browser) return { ok: false, state: 'browser_install_required' };
      browserStartup = AbortSignal.any([signal, AbortSignal.timeout(toolStartupMs)]);
      try {
        await waitForToolOperation(this.browser.executable(), browserStartup);
      } catch {
        return { ok: false, state: browserStartup.aborted ? 'unavailable' : 'browser_install_required' };
      }
      if (server.transport.kind === 'playwright_profile') {
        if (this.#closed || this.#paused || !this.browserProfile?.supported) return { ok: false, state: 'unavailable' };
        const pages = server.transport.pages;
        try {
          signal.throwIfAborted();
          assertCurrent();
          const content = await this.browserProfile.use(runId, signal, (context, active) => {
            assertCurrent();
            return readSignedInPage(context, url.href, pages, active, assertCurrent);
          }, browserStartup);
          assertCurrent();
          return { ok: true, content };
        } catch (error) {
          return { ok: false, state: error instanceof BrowserProfileBusy ? 'browser_profile_busy' : 'browser_profile_unreadable' };
        }
      }
      const stopped = await Promise.allSettled([...this.#connections]
        .filter(([, connection]) => connection.browser && connection.stopFailed).map(([key, connection]) => this.#retire(key, connection)));
      if (stopped.some(result => result.status === 'rejected')) return { ok: false, state: 'unknown' };
      tool = 'browser_navigate';
      args = { url: url.href };
    }
    const key = `${runId}/${server.id}`;
    let connection = this.#connections.get(key);
    let startup = browserStartup;
    let openedHere = false;
    const assertAdmission = () => {
      if (this.#closed || this.#paused || (this.#retryAfter.get(server.id) ?? 0) > Date.now()) {
        throw new Error('External MCP dispatch is unavailable.');
      }
      signal.throwIfAborted();
      startup?.throwIfAborted();
      assertCurrent();
    };
    try {
      assertAdmission();
      while (connection && (connection.retiring || connection.stopFailed)) {
        startup ??= AbortSignal.timeout(toolStartupMs);
        const waiting = AbortSignal.any([signal, startup]);
        const retirement = connection.retiring ?? this.#retire(key, connection);
        try {
          await waitForToolOperation(retirement, waiting);
        } catch {
          return { ok: false, state: waiting.aborted ? 'unavailable' : 'unknown' };
        }
        assertAdmission();
        connection = this.#connections.get(key);
      }
      if (connection?.abort.signal.aborted || (browserCall && connection?.pending)) return { ok: false, state: 'unavailable' };
      if (!connection) {
        connection = this.#open(key, runId, server, startup);
        this.#connections.set(key, connection);
        openedHere = true;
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
      const readiness = startup ? AbortSignal.any([requestSignal, startup]) : requestSignal;
      await waitForToolOperation(client.ready, readiness);
      readiness.throwIfAborted();
      connected = true;
      assertCurrent();
      beforeDispatch?.();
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
      const shared = !openedHere || client.pending > 1;
      const rejectedLocally = connected || signal.aborted || (!openedHere && startup?.aborted);
      if (!sent && shared && rejectedLocally && !client.abort.signal.aborted) {
        // Local admission failures do not retire a usable connection shared by other requests.
        return { ok: false, state: 'unavailable' };
      }
      if (server.transport.kind === 'streamable_http' && !this.#closed && !signal.aborted && (!connected || sent)) {
        this.#retryAfter.set(server.id, Date.now() + 5_000);
      }
      const retire = this.#retire(key, client).catch(() => console.warn('Could not confirm that an external MCP process stopped.'));
      if (connected) await retire;
      return { ok: false, state: sent ? 'unknown' : 'unavailable' };
    } finally {
      client.pending--;
      if (client.pending === 0 && !client.abort.signal.aborted) {
        client.idle = setTimeout(() => { void this.#retire(key, client, true).catch(() => console.warn('Could not confirm that an external MCP process stopped.')); }, server.config.idleTimeoutSec * 1000).unref();
      }
    }
  }

  hasRun(runId: string) {
    return this.cua?.ownsRun(runId) || this.browserProfile?.ownsRun(runId) || [...this.#connections.values()].some((connection) => connection.runId === runId);
  }

  closeRun(runId: string) {
    const pending = [...this.#connections].filter(([, connection]) => connection.runId === runId)
      .map(([key, connection]) => this.#retire(key, connection));
    if (this.browserProfile?.ownsRun(runId)) {
      const stop = this.browserProfile.closeRun(runId);
      if (stop) pending.push(stop);
    }
    const cua = this.cua?.closeRun(runId);
    if (cua) pending.push(cua);
    return Promise.allSettled(pending);
  }

  close() {
    this.#closed = true;
    const pending = [...this.#connections].map(([key, connection]) => this.#retire(key, connection));
    const profile = this.browserProfile?.close();
    if (profile) pending.push(profile);
    const installer = this.browser?.cancelInstallation();
    if (installer) pending.push(installer);
    if (this.cua) pending.push(this.cua.stopForEmergency());
    return Promise.allSettled(pending);
  }
}
