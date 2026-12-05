import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { BrowserContext } from 'playwright';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import { browserGroupExists, confirmBrowserGroupStopped, type PlaywrightRuntime } from './playwright-runtime.js';
import { toolStartupMs, waitForToolOperation } from './tool-operation.js';

export type BrowserProfileState = 'idle' | 'desktop' | 'worker' | 'stopping' | 'recovery_required';
export class BrowserProfileBusy extends Error {}

export const browserProfileLeaseKey = 'browser.profile.lease';
const desktopGenerationKey = 'browser.profile.desktop_generation';
const inspectProcesses = promisify(execFile);

type StoredLease = { token: string; serverPid: number; browserPid?: number };
type Owner = { kind: 'desktop' } | { kind: 'worker'; runId: string };
type Launch = Awaited<ReturnType<PlaywrightRuntime['launchProfile']>>;
interface Lease {
  token: string;
  owner: Owner;
  abort: AbortController;
  launch?: Launch;
  pid?: number;
  opening?: Promise<Launch>;
  stopping?: Promise<void>;
  failed: boolean;
  exitConfirmed?: boolean;
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function processExists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return true;
  }
}

function knownStopped(lease: StoredLease | null) {
  return !lease || (validPid(lease.serverPid) && !processExists(lease.serverPid)
    && validPid(lease.browserPid) && !browserGroupExists(lease.browserPid));
}

function validPid(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 1;
}

export class PlaywrightProfile {
  readonly directory: string;
  #lease?: Lease;
  #closed = false;
  #proofKey?: Buffer;

  constructor(home: string, private readonly runtime: PlaywrightRuntime, private readonly ops: OpsRepository) {
    this.directory = resolve(home, 'browser-profile');
  }

  get supported() { return process.platform === 'darwin' || process.platform === 'linux'; }
  get desktopGeneration() { return this.ops.getKv<string>(desktopGenerationKey); }

  get submissionProofKey() {
    if (this.#proofKey) return this.#proofKey;
    const path = resolve(this.directory, '..', 'browser-submission.key');
    try { writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.mode & 0o077 || info.size !== 32 || (process.getuid && info.uid !== process.getuid())) {
        throw new Error('The browser submission key is not an owner-only key file.');
      }
      const key = readFileSync(fd);
      if (key.length !== 32) throw new Error('The browser submission key changed.');
      return this.#proofKey = key;
    } finally { closeSync(fd); }
  }

  ownsRun(runId: string) {
    return this.#lease?.owner.kind === 'worker' && this.#lease.owner.runId === runId;
  }

  #stored() {
    return this.ops.getKv<StoredLease>(browserProfileLeaseKey);
  }

  status(): BrowserProfileState {
    if (this.#lease) {
      if (this.#lease.failed) return 'recovery_required';
      if (this.#lease.stopping) return 'stopping';
      return this.#lease.owner.kind;
    }
    return knownStopped(this.#stored()) ? 'idle' : 'recovery_required';
  }

  #singletonPid() {
    try {
      const target = readlinkSync(join(this.directory, 'SingletonLock'));
      const prefix = `${hostname()}-`;
      const pid = target.startsWith(prefix) ? Number(target.slice(prefix.length)) : NaN;
      if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('Unrecognized Chromium singleton owner.');
      return pid;
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
  }

  #begin(owner: Owner) {
    if (!this.supported || this.#closed || this.#lease) throw new BrowserProfileBusy('The browser profile is in use.');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(this.directory);
    if (!stat.isDirectory() || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error('Pegas browser profile must be an owner-only directory.');
    }
    const lease: Lease = { token: randomUUID(), owner, abort: new AbortController(), failed: false };
    this.ops.inTransaction(() => {
      const previous = this.#singletonPid();
      if (!knownStopped(this.#stored()) || (previous && browserGroupExists(previous))) {
        throw new BrowserProfileBusy('The browser profile is in use.');
      }
      this.ops.setKv(browserProfileLeaseKey, { token: lease.token, serverPid: process.pid });
      if (owner.kind === 'desktop') this.ops.setKv(desktopGenerationKey, lease.token);
    });
    this.#lease = lease;
    lease.opening = this.#open(lease);
    return lease;
  }

  async #open(lease: Lease) {
    const launch = await this.runtime.launchProfile(this.directory, lease.owner.kind === 'desktop');
    lease.launch = launch;
    // A Worker may time out before the browser opens. Verify a late launch for cleanup only.
    const identityDeadline = lease.owner.kind === 'worker' ? AbortSignal.timeout(1_500) : undefined;
    const opening = launch.context.browser()?.newBrowserCDPSession();
    const session = opening && await (identityDeadline ? waitForToolOperation(opening, identityDeadline) : opening);
    if (!session) throw new Error('Chromium ownership could not be verified.');
    try {
      const identity = session.send('SystemInfo.getProcessInfo');
      const { processInfo } = await (identityDeadline ? waitForToolOperation(identity, identityDeadline) : identity);
      const pid = processInfo.find(entry => entry.type === 'browser')?.id;
      if (!pid || this.#singletonPid() !== pid || !browserGroupExists(pid)) {
        throw new Error('Chromium ownership could not be verified.');
      }
      lease.pid = pid;
      this.ops.inTransaction(() => {
        if (this.#stored()?.token !== lease.token) throw new Error('The browser profile lease changed.');
        this.ops.setKv(browserProfileLeaseKey, { token: lease.token, serverPid: process.pid, browserPid: pid });
      });
      launch.context.once('close', () => {
        void this.#retire(lease).catch(() => console.warn('Could not confirm the browser profile was released.'));
      });
      return launch;
    } finally {
      const detached = session.detach().catch(() => {
        // The user may close Chromium while the ownership check is running.
      });
      if (identityDeadline) await waitForToolOperation(detached, identityDeadline);
      else await detached;
    }
  }

  async openDesktop() {
    if (this.#lease?.owner.kind === 'desktop' && !this.#lease.stopping) {
      await this.#lease.opening;
      return;
    }
    const lease = this.#begin({ kind: 'desktop' });
    try {
      await lease.opening;
    } catch (error) {
      await this.#retire(lease);
      throw error;
    }
  }

  async use<T>(runId: string, signal: AbortSignal, action: (context: BrowserContext, active: AbortSignal) => Promise<T>,
    startupDeadline = AbortSignal.timeout(toolStartupMs)) {
    const startup = AbortSignal.any([signal, startupDeadline]);
    startup.throwIfAborted();
    const lease = this.#begin({ kind: 'worker', runId });
    const active = AbortSignal.any([signal, lease.abort.signal]);
    let opened = false;
    try {
      const launch = await waitForToolOperation(lease.opening!, AbortSignal.any([startup, lease.abort.signal]));
      opened = true;
      active.throwIfAborted();
      return await action(launch.context, active);
    } finally {
      const stopping = this.#retire(lease);
      if (opened) await stopping;
      else void stopping.catch(() => console.warn('Could not confirm the browser profile was released.'));
    }
  }

  stopDesktop() {
    if (this.#lease?.owner.kind === 'desktop') return this.#retire(this.#lease);
  }

  stopRun(runId: string) {
    if (this.#lease?.owner.kind === 'worker' && this.#lease.owner.runId === runId) return this.#retire(this.#lease);
  }

  close() {
    this.#closed = true;
    if (this.#lease) return this.#retire(this.#lease);
  }

  async stopForEmergency() {
    if (this.#lease) await this.#retire(this.#lease);
    if (this.status() !== 'idle') throw new Error('Could not confirm the browser profile stopped.');
  }

  processGroups(): Array<number | undefined> {
    if (this.#lease?.exitConfirmed) return [];
    const lease = this.#stored();
    return lease && !knownStopped(lease) ? [lease.browserPid] : [];
  }

  async confirmStoppedForRecovery() {
    const lease = this.#lease;
    if (lease?.failed && (lease.exitConfirmed || (lease.pid && !browserGroupExists(lease.pid)))) {
      await lease.launch?.cleanup();
      this.ops.inTransaction(() => {
        if (this.#stored()?.token !== lease.token) throw new Error('The browser profile lease changed.');
        this.ops.deleteKv(browserProfileLeaseKey);
      });
      this.#lease = undefined;
    }
    if (this.status() !== 'idle') throw new Error('Could not confirm the browser profile stopped.');
  }

  closeRun(runId: string) {
    if (this.#lease && this.ownsRun(runId)) return this.#retire(this.#lease);
  }

  finishDesktop() {
    if (this.#lease?.owner.kind === 'desktop') return this.#retire(this.#lease);
    if (!this.#lease) return this.#recoverUnknown();
    throw new BrowserProfileBusy('The browser profile is in use.');
  }

  async #recoverUnknown() {
    const previous = this.#stored();
    if (!previous || knownStopped(previous)) return;
    if (!validPid(previous.serverPid) || processExists(previous.serverPid) || previous.browserPid !== undefined
        || /[\r\n]/.test(this.directory)) throw new BrowserProfileBusy('The browser profile is in use.');
    const marker = this.#singletonPid();
    if (marker && browserGroupExists(marker)) throw new BrowserProfileBusy('The browser profile is in use.');
    const { stdout } = await inspectProcesses('/bin/ps', ['-Aww', '-o', 'command='], { timeout: 2_000, maxBuffer: 2 * 1024 * 1024 });
    if (stdout.includes(`--user-data-dir=${this.directory}`)) throw new BrowserProfileBusy('The browser profile is in use.');
    this.ops.inTransaction(() => {
      if (this.#stored()?.token !== previous.token || processExists(previous.serverPid)) {
        throw new BrowserProfileBusy('The browser profile is in use.');
      }
      this.ops.deleteKv(browserProfileLeaseKey);
    });
  }

  #retire(lease: Lease) {
    lease.abort.abort();
    lease.stopping ??= this.#stop(lease).catch(error => {
      lease.failed = true;
      throw error;
    });
    return lease.stopping;
  }

  async #stop(lease: Lease) {
    await lease.opening?.catch(() => {
      // Startup errors go to the caller. Cleanup still owns any partly started process.
    });
    if (lease.launch) {
      const closing = lease.launch.context.close().catch(() => {
        // Validate the Chromium process group before releasing the lease.
      });
      await Promise.race([closing, delay(750, undefined, { ref: false })]);
      if (!lease.pid) throw new Error('Chromium process identity could not be verified.');
      for (let attempts = 0; attempts < 16 && browserGroupExists(lease.pid); attempts++) {
        // Chromium can remove the singleton before its workers finish exiting.
        if (attempts >= 4 && this.#singletonPid() === lease.pid) {
          await confirmBrowserGroupStopped(lease.pid);
          break;
        }
        await delay(100);
      }
      if (browserGroupExists(lease.pid)) {
        throw new Error('Chromium process identity could not be confirmed during shutdown.');
      }
      lease.exitConfirmed = true;
      await lease.launch.cleanup();
    } else if (this.#singletonPid()) {
      throw new Error('Chromium may still own the browser profile.');
    }
    this.ops.inTransaction(() => {
      if (this.#stored()?.token !== lease.token) throw new Error('The browser profile lease changed.');
      this.ops.deleteKv(browserProfileLeaseKey);
    });
    if (this.#lease === lease) this.#lease = undefined;
  }
}
