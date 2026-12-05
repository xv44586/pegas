import { createRequire } from 'node:module';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { BrowserServer } from 'playwright';
import { ManagedMcpStdio } from './managed-stdio.js';
import { PlaywrightRuntime, stopPlaywrightBrowser } from './playwright-runtime.js';

const require = createRequire(import.meta.url);

export class PlaywrightTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  #browser?: BrowserServer;
  #closeEgress?: () => void;
  #removeHome?: () => Promise<void>;
  #stdio?: ManagedMcpStdio;
  #starting?: Promise<void>;
  #closing?: Promise<void>;
  #closed = false;
  #browserStopAttempted = false;
  #browserStopped = false;

  constructor(private readonly runtime: PlaywrightRuntime, private readonly pages: string[]) {}

  processGroups(): Array<number | undefined> {
    const groups = this.#browserStopped ? [] : [this.#browser?.process().pid];
    if (this.#stdio ? !this.#stdio.exitConfirmed : !this.#browserStopped) groups.push(this.#stdio?.pgid);
    return groups;
  }

  start() {
    if (this.#starting || this.#closed) throw new Error('Playwright transport cannot start twice.');
    this.#starting = this.#start();
    return this.#starting;
  }

  async #start() {
    const { browser, closeEgress, removeHome } = await this.runtime.launchReadOnly();
    this.#browser = browser;
    this.#closeEgress = closeEgress;
    this.#removeHome = removeHome;
    this.#browser.once('close', () => { void this.close().catch(() => this.onerror?.(new Error('Chromium did not stop.'))); });
    if (this.#closed) return;
    const extension = extname(fileURLToPath(import.meta.url));
    const runner = fileURLToPath(new URL(`./playwright-mcp-stdio${extension}`, import.meta.url));
    const loader = extension === '.ts' ? ['--import', require.resolve('tsx')] : [];
    this.#stdio = new ManagedMcpStdio(process.execPath, [...loader, runner, ...this.pages],
      { playwrightEndpoint: this.#browser.wsEndpoint() });
    this.#stdio.onmessage = message => this.onmessage?.(message);
    this.#stdio.onerror = () => this.onerror?.(new Error('Playwright MCP connection failed.'));
    this.#stdio.onclose = () => { void this.close().catch(() => this.onerror?.(new Error('Chromium did not stop.'))); };
    await this.#stdio.start();
  }

  async send(message: JSONRPCMessage) {
    if (!this.#stdio || this.#closed) throw new Error('Playwright transport is closed.');
    await this.#stdio.send(message);
  }

  close() {
    this.#closed = true;
    this.#closing ??= this.#stop().catch(error => {
      this.#closing = undefined;
      throw error;
    });
    return this.#closing;
  }

  async #stopBrowser() {
    if (this.#browserStopped) return;
    const retry = this.#browserStopAttempted;
    this.#browserStopAttempted = true;
    if (this.#browser) await stopPlaywrightBrowser(this.#browser, retry);
    this.#browserStopped = true;
  }

  async #stop() {
    await this.#starting?.catch(() => {
      // Client.connect reports the startup error. Close still owns any partly started processes.
    });
    try {
      const results = await Promise.allSettled([
        this.#stdio?.close(),
        this.#stopBrowser(),
      ]);
      const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, 'Could not confirm Playwright stopped.');
      await this.#removeHome?.();
    } finally {
      this.#closeEgress?.();
      this.onclose?.();
    }
  }
}
