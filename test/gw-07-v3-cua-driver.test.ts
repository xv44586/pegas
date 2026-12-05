import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { EmergencyStop, readEmergencyStop } from '../server/src/domain/emergency-stop.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { CuaService, cuaDesktopOccupied, cuaLeaseKey } from '../server/src/mcp/cua-service.js';
import { cuaActionKey } from '../server/src/mcp/cua-receipt.js';
import { ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { parseExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { ExternalMcpRun } from '../server/src/mcp/external-mcp-run.js';
import { ManagedMcpStdio } from '../server/src/mcp/managed-stdio.js';
import { processGroupExists } from '../server/src/executor/process-group.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const calculator = 'com.apple.calculator';
const notes = 'com.apple.Notes';
const digit = 's1234abcd:2';
const windowId = 57;
const pid = 41;
const signal = new AbortController().signal;
const live = () => {};

async function fixture(options: { wrongPermissionPid?: boolean; refusal?: 'unknown' | 'stale' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pegas-cua-tests-'));
  const journal = join(directory, 'mcp.jsonl');
  const responses: Record<string, unknown> = {
    check_permissions: { accessibility: true, source: { attribution: 'driver-daemon', bundle_id: 'com.trycua.driver',
      responsible_pid: options.wrongPermissionPid ? 38 : 44 } },
    list_windows: { windows: [{ pid: 39, window_id: 56, layer: 0 }, { pid, window_id: 58, layer: 3 }, { pid, window_id: windowId, layer: 0 }] },
    get_window_state: { pid, window_id: windowId, ui_tree_revision: 7, elements: [
      { role: 'AXTextField', subrole: 'AXSecureTextField', label: 'fixture-private-text' },
      { role: 'AXRow', label: 'private-row-value' },
      { role: 'AXStaticText', title: 'Visible heading' },
      { role: 'AXButton', label: '4', actions: ['AXPress'], element_token: digit },
      { role: 'AXButton', label: 'Copy', actions: ['AXPress'], element_token: 's1234abcd:3' },
    ], observations: [{ role: 'AXStaticText', value: '\u200e6' }] },
    click: options.refusal === 'stale' ? { status: 'refused', refusal: { code: 'stale_element_token' } }
      : { path: 'ax', verified: false, effect: 'unverifiable' },
  };
  const script = join(directory, 'fixture.cjs');
  await writeFile(script, `
    const { appendFileSync } = require('node:fs');
    const { createInterface } = require('node:readline');
    const responses = ${JSON.stringify(responses)};
    createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      if (request.id === undefined) return;
      let result;
      if (request.method === 'initialize') {
        result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '0.67.0' } };
      } else {
        appendFileSync(${JSON.stringify(journal)}, JSON.stringify(request.params) + '\\n');
        const payload = responses[request.params.name];
        result = { content: [], structuredContent: payload,
          isError: payload === undefined || (${options.refusal !== undefined} && request.params.name === 'click') };
      }
      console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
    });
  `);
  const db = new TransactionManager(join(directory, 'pegas.db'));
  const ops = new OpsRepository(db);
  const start = vi.fn(async (_bundle: string, _buttons: boolean, _signal: AbortSignal, _recordDaemon: (pid: number) => void,
    recordProxy: (pid: number) => void) => new ManagedMcpStdio(process.execPath, [script], { cua: true, beforeLaunch: recordProxy }));
  const stop = vi.fn(async () => {});
  const runningPids = vi.fn(async (_bundleId: string) => [pid]);
  const service = new CuaService(ops, true, () => ({ start, stop, pgid: undefined, pid: 44 }), runningPids);
  const manager = new ExternalMcpManager(undefined, undefined, service);
  const registry = parseExternalMcpRegistry(JSON.stringify({
    version: 3, cua: { apps: [calculator, notes, 'com.apple.Passwords'], calculatorButtons: true },
    profiles: { general: { mcp: ['pegas-cua'] } },
  }));
  const run = (runId: string, mayControlCua = () => true, taskId = runId) => {
    const markTainted = vi.fn();
    const scope = new ExternalMcpRun(manager, registry, { runId, taskId, profile: 'general', reserve: live, assertRunning: live,
      mayControlCua, markTainted });
    return { scope, markTainted, call: (callId: string, tool: string, args: Record<string, unknown>) => scope.run({
      callId, tool: 'call_tool', args: { name: 'pegas-cua__' + tool, arguments: args },
    }, live, signal) };
  };
  return { service, run, start, stop, runningPids, ops, dbPath: join(directory, 'pegas.db'),
    requests: async () => (await readFile(journal, 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
    close: async () => {
      try { await service.stopForEmergency(); } finally {
        db.close();
        await rm(directory, { force: true, recursive: true });
      }
    },
  };
}

describe.skipIf(process.platform === 'win32')('GW-07 V3 CuaDriver', () => {
  it('releases an idle lease and keeps the same Run bound to its authorized application', async () => {
    const candidate = await fixture();
    const schedule = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, timeout: number) =>
      schedule(handler, timeout === 600_000 ? 80 : timeout)) as typeof setTimeout);
    try {
      const first = candidate.run('idle-owner');
      await expect(first.call('view', 'observe_window', { bundleId: calculator })).resolves.toMatchObject({ ok: true });
      const group = candidate.service.processGroups().at(-1);
      expect(group).toBeGreaterThan(1);
      await vi.waitFor(() => expect(candidate.ops.getKv(cuaLeaseKey)).toBeNull(), { timeout: 2500 });
      expect(() => process.kill(-group!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      await expect(first.call('different-app', 'observe_window', { bundleId: notes }))
        .resolves.toMatchObject({ ok: false, message: expect.stringContaining('one authorized') });
      expect(candidate.start).toHaveBeenCalledTimes(1);
      await expect(first.call('same-app', 'observe_window', { bundleId: calculator })).resolves.toMatchObject({ ok: true });
      expect(candidate.start).toHaveBeenCalledTimes(2);
    } finally {
      timer.mockRestore();
      await candidate.close();
    }
  });

  it('scopes discovery and observation, strips private fields, and dispatches a bounded button once', async () => {
    const candidate = await fixture();
    try {
      let mayPress = true;
      const first = candidate.run('active', () => mayPress);
      const second = candidate.run('queued');
      const observe = { bundleId: calculator };
      const press = { ...observe, windowId, button: digit };
      const directory = await first.scope.run({ callId: 'discovery', tool: 'find_tools', args: { query: 'pegas-cua' } }, live, signal);
      expect(directory.data).toMatchObject([{ name: 'pegas-cua__observe_window' }, { name: 'pegas-cua__press_calculator_button' }]);
      await expect(first.call('blocked', 'observe_window', { bundleId: 'com.apple.Passwords' })).resolves.toMatchObject({ ok: false });
      await expect(first.call('coordinates', 'press_calculator_button', { ...press, x: 12 })).resolves.toMatchObject({ ok: false });
      expect(candidate.start).not.toHaveBeenCalled();
      const view = await first.call('view', 'observe_window', observe);
      expect(view).toMatchObject({ ok: true, data: { text: expect.stringContaining('"display":["6"]'), taintsRun: true, risk: 'read' } });
      expect(JSON.stringify(view)).not.toContain('fixture-private-text');
      expect(JSON.stringify(view)).not.toContain('private-row-value');
      expect(JSON.stringify(view)).toContain('Visible heading');
      await expect(first.call('another-app', 'observe_window', { bundleId: notes })).resolves.toMatchObject({ ok: false, message: expect.stringContaining('one authorized') });
      await expect(second.call('busy', 'observe_window', observe)).resolves.toMatchObject({ ok: false, message: expect.stringContaining('reserved') });
      await expect(first.call('wrong-button', 'press_calculator_button', { ...press, button: 's1234abcd:3' })).resolves.toMatchObject({ ok: false });
      mayPress = false;
      await expect(first.call('downgraded', 'press_calculator_button', press)).resolves.toMatchObject({ ok: false });
      mayPress = true;
      await first.call('fresh-view', 'observe_window', observe);
      const sent = await first.call('press', 'press_calculator_button', press);
      expect(sent).toMatchObject({ ok: true, data: { risk: 'local_ui', taintsRun: true } });
      expect(await first.call('press', 'press_calculator_button', press)).toEqual(sent);
      await expect(first.call('stale', 'press_calculator_button', press)).resolves.toMatchObject({ ok: false });
      expect(candidate.ops.getKv(cuaActionKey('active'))).toEqual({ runId: 'active', pid, windowId, state: 'acknowledged' });
      await expect(first.call('read-back', 'observe_window', observe)).resolves.toMatchObject({ ok: true });
      expect(candidate.ops.getKv(cuaActionKey('active'))).toBeNull();
      expect(first.markTainted).toHaveBeenCalledWith({ serverId: 'pegas-cua', tool: 'press_calculator_button' });
      expect(candidate.runningPids.mock.calls.every(([bundleId]) => bundleId === calculator)).toBe(true);
      const requests = await candidate.requests();
      expect(requests.map(request => request.name)).toEqual(['check_permissions', 'list_windows', 'get_window_state',
        'list_windows', 'get_window_state', 'click', 'list_windows', 'get_window_state']);
      expect(requests[1].arguments).toEqual({ pid });
      expect(requests[2].arguments).toMatchObject({ pid, window_id: windowId, include_screenshot: false });
      expect(requests[5].arguments).toEqual({ target: { kind: 'window', pid, window_id: windowId }, element_token: digit,
        ui_tree_revision: 7, delivery_mode: 'background', action: 'press', button: 'left', post_action_wait: 'none' });
    } finally { await candidate.close(); }
  });

  it('uses the attributed permissions and keeps a lease until failed shutdown is independently retried', async () => {
    const candidate = await fixture({ wrongPermissionPid: true });
    try {
      candidate.stop.mockRejectedValueOnce(new Error('Daemon still running'));
      const first = candidate.run('first');
      const view = { bundleId: calculator };
      await expect(first.call('permission', 'observe_window', view)).resolves.toMatchObject({ ok: false });
      await expect(candidate.service.stopForEmergency()).rejects.toThrow('has not been confirmed stopped');
      expect(candidate.ops.getKv(cuaLeaseKey)).toBeTruthy();
      await expect(candidate.run('other').call('busy', 'observe_window', view)).resolves.toMatchObject({ ok: false, message: expect.stringContaining('reserved') });
      await candidate.service.stopForEmergency();
      expect(candidate.ops.getKv(cuaLeaseKey)).toBeNull();
      expect(await candidate.requests()).toEqual([{ name: 'check_permissions', arguments: { prompt: false } }]);
      expect(first.markTainted).not.toHaveBeenCalled();
    } finally { await candidate.close(); }
  });

  it('does not replay a button with an unknown outcome and keeps ambiguous application identities out of MCP', async () => {
    const candidate = await fixture({ refusal: 'unknown' });
    try {
      const first = candidate.run('active');
      const view = { bundleId: calculator };
      candidate.runningPids.mockResolvedValueOnce([pid, pid + 1]);
      await expect(first.call('ambiguous', 'observe_window', view)).resolves.toMatchObject({
        ok: false, message: expect.stringContaining('Multiple running instances'),
      });
      candidate.runningPids.mockResolvedValueOnce([]);
      await expect(first.call('closed', 'observe_window', view)).resolves.toMatchObject({
        ok: false, message: expect.stringContaining('Open the authorized application'),
      });
      candidate.runningPids.mockResolvedValueOnce([99]);
      await expect(first.call('no-window', 'observe_window', view)).resolves.toMatchObject({
        ok: false, message: expect.stringContaining('readable window'),
      });
      expect(first.markTainted).not.toHaveBeenCalled();
      await first.call('view', 'observe_window', view);
      const press = { ...view, windowId, button: digit };
      const refused = await first.call('press', 'press_calculator_button', press);
      expect(refused).toMatchObject({ ok: false, message: expect.stringContaining('unknown') });
      expect(await first.call('press', 'press_calculator_button', press)).toEqual(refused);
      await candidate.service.stopForEmergency();
      const restarted = new TransactionManager(candidate.dbPath);
      try {
        expect(new OpsRepository(restarted).getKv(cuaActionKey('active'))).toEqual({ runId: 'active', pid, windowId });
      } finally { restarted.close(); }
      const next = candidate.run('next', () => true, 'active');
      await expect(next.call('retry-button', 'press_calculator_button', press)).resolves.toMatchObject({ ok: false, message: expect.stringContaining('待核对') });
      expect((await candidate.requests()).map(request => request.name)).toEqual(['check_permissions', 'list_windows', 'list_windows', 'get_window_state', 'click']);
      await expect(next.call('review-state', 'observe_window', view)).resolves.toMatchObject({ ok: true });
      expect(candidate.ops.getKv(cuaActionKey('active'))).toEqual({ runId: 'active', pid, windowId });
      await expect(next.call('retry-after-old-value', 'press_calculator_button', press))
        .resolves.toMatchObject({ ok: false, message: expect.stringContaining('待核对') });
    } finally { await candidate.close(); }
  });

  it('clears the pending record when the driver proves a pre-dispatch refusal', async () => {
    const candidate = await fixture({ refusal: 'stale' });
    try {
      const first = candidate.run('active');
      const view = { bundleId: calculator };
      await first.call('view', 'observe_window', view);
      await expect(first.call('press', 'press_calculator_button', { ...view, windowId, button: digit }))
        .resolves.toMatchObject({ ok: false, message: expect.stringContaining('window changed') });
      expect(candidate.ops.getKv(cuaActionKey('active'))).toBeNull();
      expect(candidate.service.ownsRun('active')).toBe(true);
    } finally { await candidate.close(); }
  });

  it('recovers a lease after the server exits during the real proxy handshake', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pegas-cua-crash-'));
    const config = loadConfig({ PEGAS_HOME: directory, PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: 'local-cua-fixture' });
    const path = config.dbPath;
    const driverDirectory = join(directory, 'driver-directory');
    const marker = join(directory, 'proxy.pid');
    const entry = join(directory, 'server.mjs');
    const proxy = join(directory, 'proxy.cjs');
    await writeFile(proxy, `
      const { writeFileSync } = require('node:fs');
      const { createInterface } = require('node:readline');
      createInterface({ input: process.stdin }).on('line', line => {
        if (JSON.parse(line).method === 'initialize') writeFileSync(process.argv[2], String(process.pid));
      });
    `);
    await writeFile(entry, `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { resolve } from 'node:path';
      import { pathToFileURL } from 'node:url';
      const load = module => import(pathToFileURL(resolve('server/src', module)).href);
      const { CuaService } = await load('mcp/cua-service.ts');
      const { ManagedMcpStdio } = await load('mcp/managed-stdio.ts');
      const { TransactionManager } = await load('storage/db.ts');
      const { OpsRepository } = await load('storage/repositories/ops-repo.ts');
      const db = new TransactionManager(${JSON.stringify(path)});
      const daemon = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
      const service = new CuaService(new OpsRepository(db), true, driverDirectory => {
        writeFileSync(${JSON.stringify(driverDirectory)}, driverDirectory);
        return {
          pgid: daemon.pid,
          pid: daemon.pid,
          stop: async () => daemon.stdin.end(),
          start: async (_app, _buttons, _signal, started, proxyStarted) => {
            started(daemon.pid);
            return new ManagedMcpStdio(process.execPath, [${JSON.stringify(proxy)}, ${JSON.stringify(marker)}],
              { cua: true, beforeLaunch: proxyStarted });
          },
        };
      }, () => { throw new Error('Unexpected application lookup.'); });
      await service.call('owner', { apps: ['com.apple.calculator'], calculatorButtons: false }, 'observe_window',
        { bundleId: 'com.apple.calculator' }, new AbortController().signal, () => {}, () => false, 'sample');
    `);
    const server = spawn(process.execPath, ['--import', 'tsx', entry], { env: { ...process.env, TMPDIR: directory }, stdio: 'ignore' });
    const exit = once(server, 'exit');
    let db: TransactionManager | undefined;
    try {
      const proxyGroup = await vi.waitFor(async () => {
        const id = Number(await readFile(marker, 'utf8'));
        expect(id).toBeGreaterThan(1);
        return id;
      }, { timeout: 4000 });
      db = new TransactionManager(path);
      const ops = new OpsRepository(db);
      const lease = ops.getKv<{ serverPid: number; group: number; proxy: number }>(cuaLeaseKey)!;
      expect(lease.serverPid).toBe(server.pid);
      expect(lease.proxy).toBe(proxyGroup);
      expect(processGroupExists(lease.group)).toBe(true);
      expect(processGroupExists(proxyGroup)).toBe(true);
      const restoreQueue = vi.fn();
      const openEmergency = (db: TransactionManager) => {
        const ops = new OpsRepository(db);
        const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir);
        const cua = new CuaService(ops);
        bridge.setExternalMcp(new ExternalMcpManager(undefined, undefined, cua), parseExternalMcpRegistry('{}'));
        return { bridge, cua, emergency: new EmergencyStop({ config, ops, bridge,
          tasks: new TaskRepository(db, new PrivacyMasker()), sse: new SseHub(), restoreQueue,
          runs: { pauseForEmergencyStop: () => [], stopEmergencyRuns: async () => {},
            releaseEmergencyRuns: () => {}, resumeAfterEmergencyStop: () => {} },
        }) };
      };
      const first = openEmergency(db);
      expect(cuaDesktopOccupied(ops)).toBe(true);
      expect(first.emergency.stop().phase).toBe('stopping');
      await first.emergency.whenIdle();
      expect(readEmergencyStop(ops)?.groupProof).toMatchObject({ groups: [lease.group, proxyGroup], complete: true });
      expect(first.emergency.status().phase).toBe('stop_failed');
      expect(first.bridge.toolsPaused).toBe(true);
      db.close();
      db = new TransactionManager(path);
      const restarted = openEmergency(db);
      await expect(restarted.emergency.recheckFromDesktop()).rejects.toThrow('未完成核验');
      expect(restoreQueue).not.toHaveBeenCalled();
      server.kill('SIGKILL');
      await exit;
      await vi.waitFor(() => {
        expect(processGroupExists(lease.group)).toBe(false);
        expect(processGroupExists(proxyGroup)).toBe(false);
      });
      expect(cuaDesktopOccupied(new OpsRepository(db))).toBe(false);
      expect(restarted.cua.processGroups()).toEqual([]);
      await restarted.emergency.recheckFromDesktop();
      expect(restarted.emergency.status().phase).toBe('stopped');
      expect(restarted.bridge.toolsPaused).toBe(true);
      expect(restoreQueue).not.toHaveBeenCalled();
      expect(restarted.emergency.resumeFromDesktop().phase).toBe('running');
      expect(restoreQueue).toHaveBeenCalledOnce();
    } finally {
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
      await exit;
      db?.close();
      const runtime = await readFile(driverDirectory, 'utf8').catch(() => undefined);
      if (runtime?.startsWith('/tmp/pegas-cua-')) await rm(runtime, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not run a CUA executable when its process group cannot be recorded', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pegas-cua-gate-'));
    const marker = join(directory, 'launched');
    const proxy = new ManagedMcpStdio(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], "launched")', marker],
      { cua: true, beforeLaunch: () => { throw new Error('Process record was not saved'); } });
    try {
      await expect(proxy.start()).rejects.toThrow('Process record was not saved');
      await proxy.close();
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await proxy.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('retries a failed proxy stop and never reopens the transport', async () => {
    const proxy = new ManagedMcpStdio(process.execPath, ['-e', 'process.stdin.resume()']);
    await proxy.start();
    const kill = process.kill.bind(process);
    const group = -proxy.pgid!;
    let failed = false;
    const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === group && signal === 0 && !failed) {
        failed = true;
        throw new Error('Process verification failed once');
      }
      return kill(pid, signal);
    });
    try {
      await expect(proxy.close()).rejects.toThrow('verification failed once');
      await proxy.close();
      expect(() => kill(group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      await expect(proxy.start()).rejects.toThrow('cannot start twice');
    } finally {
      probe.mockRestore();
      await proxy.close();
    }
  });
});
