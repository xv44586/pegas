import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { processGroupExists } from '../executor/process-group.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import { CuaDaemon, cuaPidExists, runningCuaPids } from './cua-daemon.js';
import { calculatorDisplay, cuaRequest, safeCuaRows, windowList, windowSnapshot, type CuaButtonMode, type CuaConfig, type CuaRequest } from './cua-policy.js';
import { cuaActionKey, pendingCuaAction } from './cua-receipt.js';
import { ExternalMcpClient } from './mcp-client.js';
import type { ManagedMcpStdio } from './managed-stdio.js';
import { toolStartupMs, waitForToolOperation } from './tool-operation.js';

export const cuaLeaseKey = 'cua.desktop.lease';
const idleMs = 600_000;
type ProcessMember = 'none' | number;
type LeaseRecord = {
  token: string; runId: string; serverPid: number; group?: ProcessMember; proxy: ProcessMember | 'starting';
  directory?: string; manifestHash?: string;
};
type Snapshot = { pid: number; windowId: number; buttons: Set<string>; calculatorButtons: Set<string>; revision?: number };
type Driver = Pick<CuaDaemon, 'start' | 'stop' | 'pid' | 'pgid'> & Partial<Pick<CuaDaemon, 'recoverPrevious'>>;
interface Lease extends LeaseRecord {
  group: ProcessMember;
  proxy: ProcessMember;
  bundleId: string;
  directory: string;
  driver: Driver;
  abort: AbortController;
  client: ExternalMcpClient;
  ready?: Promise<void>;
  transport?: ManagedMcpStdio;
  snapshot?: Snapshot;
  idle?: NodeJS.Timeout;
  pending: boolean;
  stopping?: Promise<void>;
  driverStopped?: boolean;
}

type ObservationLease = { lease: Lease; startup: AbortSignal };
type WaitingObservation = { grant: () => void; cancel: () => void };

const permissions = z.object({ accessibility: z.boolean(),
  source: z.object({ attribution: z.literal('driver-daemon'), bundle_id: z.literal('com.trycua.driver'),
    responsible_pid: z.number().int().min(2) }) });
const staleTarget = z.object({ status: z.literal('refused'),
  refusal: z.object({ code: z.enum(['stale_element_token', 'stale_revision']) }) });
const acknowledgedPress = z.object({ path: z.literal('ax'), effect: z.enum(['confirmed', 'unverifiable']) });

export type CuaResult =
  | { ok: true; content: string; risk?: 'local_ui' }
  | { ok: false; state: 'cua_permission_required'; bundleId: string }
  | { ok: false; state: 'failed' | 'unknown' | 'cua_busy' | 'cua_unavailable' | 'cua_app_bound' | 'cua_review' | 'cua_stale'
    | 'cua_app_closed' | 'cua_app_ambiguous' | 'cua_window_missing' };
class CuaBusy extends Error {}
class CuaStale extends Error {}
class CuaPermissionRequired extends Error {}

const usablePid = (pid: number | undefined): pid is number => Number.isSafeInteger(pid) && typeof pid === 'number' && pid > 1;
const groupStopped = (member: LeaseRecord['group'] | LeaseRecord['proxy']) =>
  member === 'none' || (typeof member === 'number' && usablePid(member) && !processGroupExists(member));
function stopped(previous: LeaseRecord | null) {
  return !previous || (usablePid(previous.serverPid) && !cuaPidExists(previous.serverPid)
    && groupStopped(previous.group) && groupStopped(previous.proxy));
}

export function cuaRunStillOwned(ops: OpsRepository, runId: string) {
  const own = ops.getKv<LeaseRecord>(cuaLeaseKey);
  return own?.runId === runId && !stopped(own);
}

export function cuaDesktopOccupied(ops: OpsRepository): boolean {
  return !stopped(ops.getKv<LeaseRecord>(cuaLeaseKey));
}

export class CuaService {
  #lease?: Lease;
  #paused = false;
  readonly #waiting = new Map<string, WaitingObservation>();
  #recovering?: Promise<void>;
  readonly #appsByRun = new Map<string, string>();

  constructor(private readonly ops: OpsRepository, private readonly supported = process.platform === 'darwin',
    private readonly createDriver: (directory: string) => Driver = directory => new CuaDaemon(directory),
    private readonly runningPids = runningCuaPids) {}

  ownsRun(runId: string) { return this.#lease?.runId === runId || this.#appsByRun.has(runId) || this.#waiting.has(runId); }

  processGroups() {
    const active = this.#lease;
    if (active) return [
      ...(active.driverStopped || active.group === 'none' ? [] : [active.group]),
      ...(active.proxy === 'none' || active.transport?.exitConfirmed ? [] : [active.proxy]),
    ];
    const previous = this.ops.getKv<LeaseRecord>(cuaLeaseKey);
    if (stopped(previous)) return [];
    return [previous?.group, previous?.proxy]
      .filter(member => member !== 'none')
      .map(member => typeof member === 'number' ? member : undefined);
  }

  #begin(runId: string, bundleId: string, allowButtons: boolean, signal: AbortSignal, live: () => void) {
    signal.throwIfAborted();
    live();
    const token = randomUUID();
    const directory = mkdtempSync('/tmp/pegas-cua-');
    let driver;
    try {
      driver = this.createDriver(directory);
      this.ops.inTransaction(() => {
        if (!stopped(this.ops.getKv<LeaseRecord>(cuaLeaseKey))) throw new CuaBusy('CuaDriver is already owned.');
        this.ops.setKv(cuaLeaseKey, { token, runId, serverPid: process.pid, directory, group: 'none', proxy: 'none' });
      });
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
    const lease: Lease = {
      token, serverPid: process.pid, runId, bundleId, directory, driver, group: 'none', proxy: 'none',
      abort: new AbortController(), pending: false, client: new ExternalMcpClient({ name: 'Pegas', version: '3.0.0' }),
    };
    this.#lease = lease;
    this.#appsByRun.set(runId, bundleId);
    lease.ready = this.#open(lease, allowButtons, signal, live);
    return lease;
  }

  #recordProcesses(lease: Lease, group: ProcessMember, proxy: ProcessMember, manifestHash: string | undefined) {
    this.ops.inTransaction(() => {
      if (this.ops.getKv<LeaseRecord>(cuaLeaseKey)?.token !== lease.token) throw new Error('CuaDriver lease changed.');
      this.ops.setKv(cuaLeaseKey, { token: lease.token, runId: lease.runId, serverPid: process.pid,
        directory: lease.directory, group, proxy, manifestHash });
    });
    lease.group = group;
    lease.proxy = proxy;
    lease.manifestHash = manifestHash;
  }

  async #open(lease: Lease, allowButtons: boolean, signal: AbortSignal, live: () => void) {
    const startup = AbortSignal.any([signal, lease.abort.signal]);
    const record = (group: ProcessMember, proxy: ProcessMember, manifestHash: string | undefined) => {
      startup.throwIfAborted();
      live();
      this.#recordProcesses(lease, group, proxy, manifestHash);
    };
    const transport = await lease.driver.start(lease.bundleId, allowButtons, startup,
      (group, hash) => record(group, 'none', hash), proxy => record(lease.group, proxy, lease.manifestHash));
    lease.transport = transport;
    startup.throwIfAborted();
    live();
    await waitForToolOperation(lease.client.connect(transport, { signal: startup, timeout: 1_200 }), startup);
    if (!usablePid(transport.pgid) || transport.pgid !== lease.proxy) {
      throw new Error('CuaDriver MCP proxy process could not be verified.');
    }
    const access = permissions.parse(await this.#request(lease, 'check_permissions', { prompt: false }, startup));
    if (access.source.responsible_pid !== lease.driver.pid) throw new Error('CuaDriver permissions belong to a different process.');
    if (!access.accessibility) throw new CuaPermissionRequired('The verified CuaDriver lacks accessibility permission.');
  }

  #waitForLease(runId: string, signal: AbortSignal, acquire: () => ObservationLease): Promise<ObservationLease> {
    signal.throwIfAborted();
    if (this.#waiting.has(runId)) throw new CuaBusy('This Run is already waiting for the desktop.');
    return new Promise<ObservationLease>((resolve, reject) => {
      const remove = () => {
        signal.removeEventListener('abort', cancelled);
        this.#waiting.delete(runId);
      };
      const cancelled = () => {
        remove();
        reject(new CuaBusy('The desktop request was cancelled.'));
      };
      this.#waiting.set(runId, {
        cancel: cancelled,
        grant: () => {
          remove();
          try { resolve(acquire()); }
          catch (error) { reject(error); }
        },
      });
      signal.addEventListener('abort', cancelled, { once: true });
    });
  }

  #grantNext() {
    if (this.#paused) return;
    for (const waiter of this.#waiting.values()) {
      if (this.#lease) return;
      waiter.grant();
    }
  }

  #cancelWaiting() {
    for (const waiter of this.#waiting.values()) waiter.cancel();
  }

  pauseForEmergencyStop() {
    this.#paused = true;
    this.#cancelWaiting();
  }

  resumeAfterEmergencyStop() { this.#paused = false; }

  async call(runId: string, config: CuaConfig, tool: string, args: unknown, signal: AbortSignal,
    live: () => void, mayPress: () => boolean, taskId: string): Promise<CuaResult> {
    const input = cuaRequest(config, tool, args, mayPress);
    if (!input) return { ok: false, state: 'failed' };
    if (!this.supported) return { ok: false, state: 'cua_unavailable' };
    if (input.kind === 'press' && pendingCuaAction(this.ops, taskId)) return { ok: false, state: 'cua_review' };
    const current = this.#lease;
    const owned = current?.runId === runId ? current : undefined;
    const boundApp = this.#appsByRun.get(runId);
    if (boundApp && boundApp !== input.bundleId) return { ok: false, state: 'cua_app_bound' };
    if (this.#paused || owned?.pending || owned?.abort.signal.aborted
        || (current?.abort.signal.aborted && !current.stopping)) {
      return { ok: false, state: 'cua_busy' };
    }
    if (input.kind === 'press' && !owned) return { ok: false, state: current ? 'cua_busy' : 'failed' };
    const acquire = () => {
      const startup = AbortSignal.any([signal, AbortSignal.timeout(toolStartupMs)]);
      const allowPress = mayPress() && (config.allowActions || (config.calculatorButtons && input.bundleId === 'com.apple.calculator'));
      const lease = this.#begin(runId, input.bundleId, allowPress, startup, live);
      lease.pending = true;
      return { lease, startup };
    };
    let admission: ObservationLease;
    try {
      admission = owned ? { lease: owned, startup: signal }
        : current ? await this.#waitForLease(runId, signal, acquire) : acquire();
    } catch (error) {
      return { ok: false, state: error instanceof CuaBusy ? 'cua_busy' : 'cua_unavailable' };
    }
    const { lease, startup } = admission;
    if (owned) lease.pending = true;
    clearTimeout(lease.idle);
    let sentAction = false;
    try {
      await waitForToolOperation(lease.ready!, startup);
      const active = AbortSignal.any([signal, lease.abort.signal]);
      const authorize = () => {
        active.throwIfAborted();
        live();
      };
      authorize();
      const buttonMode: CuaButtonMode = !mayPress() ? 'none'
        : config.allowActions ? 'actions'
        : config.calculatorButtons && lease.bundleId === 'com.apple.calculator' ? 'calculator'
        : 'none';
      if (input.kind === 'observe') return await this.#observe(lease, input, buttonMode, active, authorize, taskId);
      if (!mayPress()) return { ok: false, state: 'failed' };
      const last = lease.snapshot;
      lease.snapshot = undefined;
      const allowedButtons = input.scope === 'calculator' ? last?.calculatorButtons : last?.buttons;
      if (!allowedButtons?.has(input.button) || last?.windowId !== input.windowId || last.revision === undefined) return { ok: false, state: 'failed' };
      const pid = await this.#appPid(lease, active, authorize);
      if (last.pid !== pid) return { ok: false, state: 'failed' };
      authorize();
      if (!mayPress()) return { ok: false, state: 'failed' };
      const action = { runId, pid, windowId: last.windowId };
      this.ops.setKv(cuaActionKey(taskId), action);
      sentAction = true;
      acknowledgedPress.parse(await this.#request(lease, 'click', { target: { kind: 'window', pid, window_id: last.windowId },
        element_token: input.button, ui_tree_revision: last.revision, delivery_mode: 'background', action: 'press',
        button: 'left', post_action_wait: 'none' }, active));
      authorize();
      this.ops.setKv(cuaActionKey(taskId), { ...action, state: 'acknowledged' });
      const content = lease.bundleId === 'com.apple.calculator'
        ? 'Calculator button sent. Observe the window to verify the result.'
        : 'UI action sent. Observe the window to verify the result.';
      return { ok: true, content, risk: 'local_ui' };
    } catch (error) {
      if (sentAction && error instanceof CuaStale) {
        this.ops.deleteKv(cuaActionKey(taskId));
        return { ok: false, state: 'cua_stale' };
      }
      void this.#retire(lease).catch(() => console.warn('Could not confirm CuaDriver stopped.'));
      if (error instanceof CuaPermissionRequired) return { ok: false, state: 'cua_permission_required', bundleId: lease.bundleId };
      return { ok: false, state: sentAction ? 'unknown' : 'cua_unavailable' };
    } finally {
      lease.pending = false;
      if (!lease.stopping) lease.idle = setTimeout(() => {
        void this.#retire(lease).catch(() => console.warn('Could not confirm CuaDriver stopped.'));
      }, idleMs).unref();
    }
  }

  async #request(lease: Lease, name: string, args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    const response = CallToolResultSchema.parse(await lease.client.callTool({ name, arguments: args }, CallToolResultSchema, { signal, timeout: 8_000 }));
    if (name === 'click' && staleTarget.safeParse(response.structuredContent).success) throw new CuaStale('Calculator window changed.');
    if (response.isError) throw new Error('The authorized CuaDriver tool refused the request.');
    return response.structuredContent;
  }

  async #appPid(lease: Lease, signal: AbortSignal, live: () => void) {
    live();
    const pids = await this.runningPids(lease.bundleId, signal);
    if (pids.length > 1) return 'ambiguous';
    return pids[0];
  }

  async #observe(lease: Lease, input: Extract<CuaRequest, { kind: 'observe' }>, buttonMode: CuaButtonMode, signal: AbortSignal,
    live: () => void, taskId: string): Promise<CuaResult> {
    lease.snapshot = undefined;
    const pid = await this.#appPid(lease, signal, live);
    if (pid === 'ambiguous') return { ok: false, state: 'cua_app_ambiguous' };
    if (!pid) return { ok: false, state: 'cua_app_closed' };
    live();
    const { windows } = windowList.parse(await this.#request(lease, 'list_windows', { pid }, signal));
    const authorized = windows.filter(window => window.pid === pid && window.layer === 0);
    if (authorized.length === 0) return { ok: false, state: 'cua_window_missing' };
    const target = input.windowId !== undefined ? authorized.find(window => window.window_id === input.windowId)
      : authorized.length === 1 ? authorized[0] : undefined;
    if (!target) return { ok: true, content: JSON.stringify(authorized.map(window => ({ windowId: window.window_id, title: window.title?.slice(0, 150) }))) };
    live();
    const snapshot = windowSnapshot.parse(await this.#request(lease, 'get_window_state', { pid, window_id: target.window_id,
      include_screenshot: false, tree_format: 'elements', max_elements: 100 }, signal));
    if (snapshot.pid !== pid || snapshot.window_id !== target.window_id) return { ok: false, state: 'failed' };
    const calculator = lease.bundleId === 'com.apple.calculator';
    const rows = safeCuaRows(snapshot.elements ?? [], buttonMode);
    const calculatorTokens = calculator && buttonMode !== 'none'
      ? new Set(safeCuaRows(snapshot.elements ?? [], 'calculator').flatMap(row => row.button ? [row.button] : []))
      : new Set<string>();
    const display = calculator ? calculatorDisplay(snapshot.observations ?? []).slice(0, 4) : undefined;
    live();
    const pending = pendingCuaAction(this.ops, taskId);
    const verified = calculator ? Boolean(display?.length) : (rows.length > 0 || snapshot.ui_tree_revision !== undefined);
    if (verified && pending?.state === 'acknowledged' && pending.runId === lease.runId
        && pending.pid === pid && pending.windowId === target.window_id) {
      this.ops.deleteKv(cuaActionKey(taskId));
    }
    lease.snapshot = {
      pid, windowId: target.window_id,
      buttons: new Set(rows.flatMap(row => row.button ? [row.button] : [])),
      calculatorButtons: calculatorTokens,
      revision: snapshot.ui_tree_revision,
    };
    return { ok: true, content: JSON.stringify({ windowId: target.window_id, display, elements: rows }) };
  }

  closeRun(runId: string) {
    this.#waiting.get(runId)?.cancel();
    this.#appsByRun.delete(runId);
    if (this.#lease?.runId === runId) return this.#retire(this.#lease);
  }

  recoverOrphan() {
    this.#recovering ??= this.#recoverOrphan().finally(() => { this.#recovering = undefined; });
    return this.#recovering;
  }

  async #recoverOrphan() {
    const previous = this.ops.getKv<LeaseRecord>(cuaLeaseKey);
    if (!this.supported || this.#lease || !previous || !usablePid(previous.serverPid) || cuaPidExists(previous.serverPid)
        || typeof previous.group !== 'number' || !usablePid(previous.group) || !processGroupExists(previous.group)) return;
    if (!previous.directory || !previous.manifestHash) throw new Error('CuaDriver has no authenticated recovery record.');
    const assertOldOwner = () => {
      const current = this.ops.getKv<LeaseRecord>(cuaLeaseKey);
      if (this.#lease || cuaPidExists(previous.serverPid) || current?.token !== previous.token
          || current.group !== previous.group || current.proxy !== previous.proxy || current.serverPid !== previous.serverPid
          || current.directory !== previous.directory || current.manifestHash !== previous.manifestHash) {
        throw new Error('CuaDriver recovery lease changed.');
      }
    };
    const previousDriver = this.createDriver(previous.directory);
    if (!previousDriver.recoverPrevious) throw new Error('CuaDriver recovery is unavailable.');
    await previousDriver.recoverPrevious(previous.group, previous.manifestHash, assertOldOwner);
  }

  async stopForEmergency() {
    this.#cancelWaiting();
    if (this.#lease) await this.#retire(this.#lease);
    this.ops.inTransaction(() => {
      const previous = this.ops.getKv<LeaseRecord>(cuaLeaseKey);
      if (!stopped(previous)) throw new Error('CuaDriver has an unconfirmed owner.');
      if (previous) this.ops.deleteKv(cuaLeaseKey);
    });
  }

  #retire(lease: Lease) {
    clearTimeout(lease.idle);
    lease.abort.abort();
    lease.stopping ??= this.#stop(lease).catch(error => {
      lease.stopping = undefined;
      this.#cancelWaiting();
      throw error;
    });
    return lease.stopping;
  }

  async #stop(lease: Lease) {
    await lease.ready?.catch(() => {
      // The initiating call reports startup failure. Any daemon it spawned still needs to stop.
    });
    const stopDriver = async () => {
      if (!lease.driverStopped) {
        await lease.driver.stop();
        lease.driverStopped = true;
      }
    };
    const outcomes = await Promise.allSettled([stopDriver(), lease.transport?.close()]);
    if (outcomes.some(outcome => outcome.status === 'rejected')) throw new Error('CuaDriver has not been confirmed stopped.');
    await rm(lease.directory, { recursive: true, force: true });
    this.ops.inTransaction(() => {
      if (this.ops.getKv<LeaseRecord>(cuaLeaseKey)?.token !== lease.token) throw new Error('CuaDriver lease changed.');
      this.ops.deleteKv(cuaLeaseKey);
    });
    if (this.#lease === lease) {
      this.#lease = undefined;
      this.#grantNext();
    }
  }
}
