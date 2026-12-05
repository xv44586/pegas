import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { startGatedCua } from './cua-launch.js';

const maxBytes = 1024 * 1024;
export const cuaOfflineEnv = { CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_UPDATE_CHECK: '0' };

export class ManagedMcpStdio implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  #child?: ChildProcess;
  #closing?: Promise<void>;
  #closed = false;
  #stopAttempted = false;
  #exitConfirmed = false;
  #isolatedHome?: string;
  readonly #buffer = new ReadBuffer({ maxBufferSize: maxBytes });

  constructor(
    private readonly executable: string,
    private readonly args: string[],
    private readonly builtin?: { playwrightEndpoint: string } | { cua: true; beforeLaunch: (pgid: number) => void },
  ) {}

  get pid(): number | undefined { return this.#child?.pid; }

  get pgid(): number | undefined { return process.platform === 'win32' ? undefined : this.pid; }
  get exitConfirmed() { return this.#exitConfirmed; }

  async start(): Promise<void> {
    if (this.#child || this.#closed) throw new Error('MCP transport cannot start twice.');
    const home = await mkdtemp(join(tmpdir(), 'pegas-mcp-'));
    if (this.#closed) {
      await rm(home, { recursive: true, force: true });
      throw new Error('MCP transport was closed before launch.');
    }
    this.#isolatedHome = home;
    const env = process.platform === 'win32'
      ? { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PATH: process.env.SystemRoot }
      : { HOME: home, PATH: '/usr/bin:/bin' };
    const options = {
      cwd: home,
      env: { ...env, ...(this.builtin && 'cua' in this.builtin ? cuaOfflineEnv : this.builtin && {
        PEGAS_PLAYWRIGHT_ENDPOINT: this.builtin.playwrightEndpoint,
        ELECTRON_RUN_AS_NODE: process.versions.electron ? '1' : undefined,
      }) },
    };
    const cua = this.builtin && 'cua' in this.builtin ? this.builtin : undefined;
    const gated = cua && startGatedCua(this.executable, this.args, options, ['pipe', 'pipe', 'ignore']);
    const child = gated?.child ?? spawn(this.executable, this.args, {
      ...options, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.#child = child;
    child.stdin?.on('error', () => this.#fail());
    child.stdout?.on('error', () => this.#fail());
    child.on('error', () => this.#fail());
    child.on('exit', () => { void this.close().catch(() => this.onerror?.(new Error('MCP processes did not stop.'))); });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.#closed) return;
      try {
        this.#buffer.append(chunk);
        for (let message = this.#buffer.readMessage(); message; message = this.#buffer.readMessage()) this.onmessage?.(message);
      } catch {
        this.#fail();
      }
    });
    if (gated && cua) gated.release(cua.beforeLaunch);
    await once(child, 'spawn');
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stream = this.#child?.stdin;
    if (!stream?.writable || this.#closed) throw new Error('MCP transport is closed.');
    const line = serializeMessage(message);
    if (Buffer.byteLength(line) > maxBytes) throw new Error('MCP request exceeds the frame limit.');
    await new Promise<void>((resolve, reject) => stream.write(line, (err) => err ? reject(err) : resolve()));
  }

  #fail() {
    this.onerror?.(new Error('MCP stdio connection failed.'));
    void this.close().catch(() => this.onerror?.(new Error('MCP processes did not stop.')));
  }

  close(): Promise<void> {
    this.#closed = true;
    this.#closing ??= this.#stop().catch(error => {
      this.#closing = undefined;
      throw error;
    });
    return this.#closing;
  }

  async #stop(): Promise<void> {
    this.#child?.stdin?.end();
    this.#child?.stdout?.destroy();
    this.#buffer.clear();
    try {
      if (!this.#exitConfirmed) {
        const retry = this.#stopAttempted;
        this.#stopAttempted = true;
        if (!(await this.#waitForExit(250))) {
          this.#signal('SIGTERM', retry);
          if (!(await this.#waitForExit(600))) {
            this.#signal('SIGKILL', retry);
            if (!(await this.#waitForExit(600))) throw new Error('MCP processes did not stop.');
          }
        }
        this.#exitConfirmed = true;
      }
      if (this.#isolatedHome) await rm(this.#isolatedHome, { recursive: true, force: true });
    } finally {
      this.onclose?.();
    }
  }

  #alive(): boolean {
    if (this.pgid !== undefined) {
      try {
        process.kill(-this.pgid, 0);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') return false;
        if (code === 'EPERM') return true;
        throw error;
      }
    }
    return this.#childAlive();
  }

  #childAlive() {
    return Boolean(this.#child?.pid && this.#child.exitCode === null && this.#child.signalCode === null);
  }

  #signal(signal: NodeJS.Signals, retry: boolean) {
    if (retry && !this.#childAlive()) throw new Error('MCP process group identity could not be verified.');
    try {
      if (this.pgid !== undefined) process.kill(-this.pgid, signal);
      else this.#child?.kill(signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ESRCH' && code !== 'EPERM') throw error;
    }
  }

  async #waitForExit(timeout: number) {
    const deadline = Date.now() + timeout;
    while (this.#alive() && Date.now() < deadline) await delay(20);
    return !this.#alive();
  }
}
