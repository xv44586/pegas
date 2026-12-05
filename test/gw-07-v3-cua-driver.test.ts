import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TaskSchema } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { EmergencyStop, readEmergencyStop } from '../server/src/domain/emergency-stop.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { createPiRpcAdapter } from '../server/src/executor/adapters/pi-rpc-adapter.js';
import { buildPiWorkspaceExtension } from '../server/src/executor/adapters/pi-workspace-extension.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { CuaService, cuaDesktopOccupied, cuaLeaseKey } from '../server/src/mcp/cua-service.js';
import { cuaActionKey, recordCuaSetup } from '../server/src/mcp/cua-receipt.js';
import { ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { loadExternalMcpRegistry, parseExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { ExternalMcpRun } from '../server/src/mcp/external-mcp-run.js';
import { ManagedMcpStdio } from '../server/src/mcp/managed-stdio.js';
import { processGroupExists } from '../server/src/executor/process-group.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const calculator = 'com.apple.calculator';
const notes = 'com.apple.Notes';
const digit = 's1234abcd:2';
const windowId = 57;
const pid = 41;
const signal = new AbortController().signal;
const live = () => {};

async function fixture(options: { wrongPermissionPid?: boolean; missingAccessibility?: boolean; refusal?: 'unknown' | 'stale' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pegas-cua-tests-'));
  const journal = join(directory, 'mcp.jsonl');
  const missingAccessibility = join(directory, 'accessibility-missing');
  if (options.missingAccessibility) await writeFile(missingAccessibility, '');
  const responses: Record<string, unknown> = {
    check_permissions: { source: { attribution: 'driver-daemon', bundle_id: 'com.trycua.driver',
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
    const { appendFileSync, existsSync } = require('node:fs');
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
        const entry = responses[request.params.name];
        const payload = request.params.name === 'check_permissions'
          ? { ...entry, accessibility: !existsSync(${JSON.stringify(missingAccessibility)}) } : entry;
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
  const registryConfig = {
    version: 3, cua: { apps: [calculator, notes, 'com.apple.Passwords'], calculatorButtons: true },
    profiles: { general: { mcp: ['pegas-cua'] } },
  };
  const registry = parseExternalMcpRegistry(JSON.stringify(registryConfig));
  const run = (runId: string, mayControlCua = () => true, taskId = runId, currentRegistry = () => registry) => {
    const markTainted = vi.fn();
    const scope = new ExternalMcpRun(manager, registry, { runId, taskId, profile: 'general', reserve: live, assertRunning: live,
      mayControlCua, markTainted }, currentRegistry);
    return { scope, markTainted, call: (callId: string, tool: string, args: Record<string, unknown>, connection = signal) => scope.run({
      callId, tool: 'call_tool', args: { name: 'pegas-cua__' + tool, arguments: args },
    }, live, connection) };
  };
  return { directory, db, service, manager, registry, registryConfig, run, start, stop, runningPids, ops, dbPath: join(directory, 'pegas.db'),
    authorizeAccessibility: () => rm(missingAccessibility, { force: true }),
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
  it('distinguishes verified missing accessibility from an unattributed response before inspecting windows', async () => {
    for (const wrongPermissionPid of [false, true]) {
      const fixtureDriver = await fixture({ missingAccessibility: true, wrongPermissionPid });
      try {
        const transport = fixtureDriver.registry.servers.get('pegas-cua')!.transport;
        if (transport.kind !== 'cua') throw new Error('Missing test CUA registration.');
        const output = await fixtureDriver.service.call('run-setup', transport.config,
          'observe_window', { bundleId: calculator }, signal, live, live, 'task-setup');
        expect(output).toEqual(wrongPermissionPid ? { ok: false, state: 'cua_unavailable' }
          : { ok: false, state: 'cua_permission_required', bundleId: calculator });
        expect(await fixtureDriver.requests()).toEqual([{ name: 'check_permissions', arguments: { prompt: false } }]);
      } finally {
        await fixtureDriver.close();
      }
    }
  });

  it('publishes a diagnostic through the current authorized capability and never projects another task or Run', async () => {
    const f = await fixture({ missingAccessibility: true });
    const config = loadConfig({ PEGAS_HOME: join(f.directory, 'runtime'), PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: 'pi', PEGAS_API_TOKEN: randomUUID() });
    const tasks = new TaskRepository(f.db, new PrivacyMasker());
    const projects = new ProjectRepository(f.db);
    const now = new Date().toISOString();
    const task = TaskSchema.parse({
      id: 'cua-current-task', projectId: null, title: 'Observe Calculator', intent: 'Observe Calculator',
      workspaceMode: { kind: 'none' }, workerProfile: 'general', executorId: 'pi', status: 'running',
      clarifiedGoal: null, mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
      activeRunId: 'run-cua-first', createdAt: now, updatedAt: now,
    });
    tasks.insertTask(task);
    tasks.insertTask({ ...task, id: 'cua-other-task', activeRunId: null });
    tasks.writeAheadQueuedRun(task, task.activeRunId!);
    expect(tasks.claimQueuedRun(task.id, task.activeRunId!)).toBe(true);
    const ops = f.ops;
    const sse = new SseHub();
    const broadcast = vi.spyOn(sse, 'broadcast');
    const registryPath = join(config.homeDir, 'registry.yaml');
    const restoreRegistry = () => writeFile(registryPath, JSON.stringify(f.registryConfig), { mode: 0o600 });
    await restoreRegistry();
    const scope = new ExternalMcpRun(f.manager, f.registry, {
      taskId: task.id, runId: task.activeRunId!, profile: task.workerProfile, reserve: live, assertRunning: live,
      markTainted: vi.fn(), recordCuaSetup: (bundleId) => recordCuaSetup({ tasks, ops, sse }, task.id, task.activeRunId!, task.workerProfile, bundleId),
    }, () => loadExternalMcpRegistry(config.homeDir));
    const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, new MemoryRepository(f.db), tasks);
    const { server } = createApiServer({ config, tx: f.db, tasks, projects, ops, executors: new ExecutorRegistry(), sse });
    try {
      await bridge.start();
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const cap = JSON.parse(await readFile(bridge.issueCapability(task.activeRunId!, null, task.id,
        { requireLiveRun: true, externalMcp: scope }), 'utf8'));
      const call = (callId: string, bundleId = calculator) => new Promise<{ status?: number; result: unknown }>((resolve, reject) => {
        const req = httpRequest({ socketPath: config.bridgeSocketPath, path: '/bridge/mcp/call-tool', method: 'POST',
          headers: { 'x-pegas-cap': cap.secret, 'content-type': 'application/json' } }, async res => {
          try { resolve({ status: res.statusCode, result: JSON.parse((await Array.fromAsync(res)).join('')) }); }
          catch (error) { reject(error); }
        });
        req.on('error', reject).end(JSON.stringify({ callId, tool: 'call_tool', args: { name: 'pegas-cua__observe_window', arguments: { bundleId } } }));
      });
      const detail = (taskId: string) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/tasks/${taskId}?view=focus`,
        { headers: { authorization: `Bearer ${config.apiToken}` } }).then(response => response.json());
      expect(await call('blocked-app', 'com.apple.keychainaccess')).toMatchObject({ result: { ok: false } });
      const realCall = f.manager.call.bind(f.manager);
      vi.spyOn(f.manager, 'call').mockImplementationOnce(async (...args) => {
        const result = await realCall(...args);
        await writeFile(registryPath, '{ "version": 3 }');
        return result;
      });
      expect(await call('revoked-during-permission-check')).toMatchObject({ result: { ok: false } });
      expect(await detail(task.id)).not.toHaveProperty('cuaSetup');
      expect(broadcast).not.toHaveBeenCalled();

      await restoreRegistry();
      await vi.waitFor(() => expect(cuaDesktopOccupied(ops)).toBe(false));
      const first = await call('missing-accessibility');
      expect(first).toMatchObject({ status: 200, result: { ok: false, message: expect.stringContaining('accessibility permission') } });
      expect(await call('missing-accessibility')).toEqual(first);
      expect(await detail(task.id)).toMatchObject({ cuaSetup: { runId: task.activeRunId } });
      expect(await detail('cua-other-task')).not.toHaveProperty('cuaSetup');
      expect(broadcast).toHaveBeenCalledExactlyOnceWith({ type: 'timeline_updated', eventId: 'cua-setup:run-cua-first', taskId: task.id });
      for (const [reason, registry] of [
        ['only a different app', { ...f.registryConfig, cua: { apps: [notes] } }],
        ['only a differently cased bundle ID', { ...f.registryConfig, cua: { apps: ['com.apple.Calculator'] } }],
        ['former app explicitly blocked', { ...f.registryConfig, cua: { ...f.registryConfig.cua, blockedBundleIds: [calculator] } }],
        ['a different profile', { ...f.registryConfig, profiles: { builder: { mcp: ['pegas-cua'] } } }],
        ['no CUA registration', { version: 3 }],
      ] as const) {
        await writeFile(registryPath, JSON.stringify(registry));
        expect(await detail(task.id), reason).not.toHaveProperty('cuaSetup');
      }
      await writeFile(registryPath, '[');
      expect(await detail(task.id), 'invalid registry').not.toHaveProperty('cuaSetup');
      await rm(registryPath);
      expect(await detail(task.id), 'missing registry').not.toHaveProperty('cuaSetup');
      await restoreRegistry();
      expect(await detail(task.id)).toMatchObject({ cuaSetup: { runId: task.activeRunId } });

      await vi.waitFor(() => expect(cuaDesktopOccupied(ops)).toBe(false));
      await f.authorizeAccessibility();
      expect(await call('authorized-observation')).toMatchObject({ status: 200, result: { ok: true } });
      expect(await detail(task.id)).not.toHaveProperty('cuaSetup');
      recordCuaSetup({ tasks, ops, sse }, task.id, task.activeRunId!, task.workerProfile, calculator);
      tasks.writeAheadQueuedRun(task, 'run-cua-next');
      expect(await call('old-capability')).toMatchObject({ status: 409 });
      expect(await detail(task.id)).not.toHaveProperty('cuaSetup');
    } finally {
      await bridge.close();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await f.close();
    }
  });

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
      const waiting = second.call('wait', 'observe_window', observe);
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
      expect(candidate.start).toHaveBeenCalledOnce();
      expect(second.markTainted).not.toHaveBeenCalled();
      const release = Promise.withResolvers<void>();
      candidate.stop.mockImplementationOnce(() => release.promise);
      const retire = candidate.service.closeRun('active');
      try {
        await vi.waitFor(() => expect(candidate.stop).toHaveBeenCalledOnce());
        expect(candidate.start).toHaveBeenCalledOnce();
        expect(candidate.ops.getKv(cuaLeaseKey)).toMatchObject({ runId: 'active' });
      } finally { release.resolve(); }
      await retire;
      await expect(waiting).resolves.toMatchObject({ ok: true });
      expect(candidate.start).toHaveBeenCalledTimes(2);
      expect(candidate.ops.getKv(cuaLeaseKey)).toMatchObject({ runId: 'queued' });

    } finally { await candidate.close(); }
  });

  it('skips disconnected and revoked observers and grants remaining requests in arrival order', async () => {
    const candidate = await fixture();
    const view = { bundleId: calculator };
    const connection = new AbortController();
    let registry = candidate.registry;
    try {
      const owner = candidate.run('owner');
      await expect(owner.call('own', 'observe_window', view)).resolves.toMatchObject({ ok: true });
      const disconnected = candidate.run('disconnected');
      const revoked = candidate.run('revoked', () => true, 'revoked', () => registry);
      const first = candidate.run('first');
      const last = candidate.run('last');
      const abandoned = disconnected.call('wait', 'observe_window', view, connection.signal);
      const noAccess = revoked.call('wait', 'observe_window', view);
      const before = first.call('wait', 'observe_window', view);
      const replay = first.call('wait', 'observe_window', view);
      const after = last.call('wait', 'observe_window', view);
      await vi.waitFor(() => expect(candidate.manager.hasRun('last')).toBe(true));
      await expect(candidate.run('blocked').call('blacklist', 'observe_window', { bundleId: 'com.apple.Passwords' }))
        .resolves.toMatchObject({ ok: false });
      await expect(candidate.run('press-other').call('press', 'press_calculator_button', { ...view, windowId, button: digit }))
        .resolves.toMatchObject({ ok: false });
      expect(candidate.manager.hasRun('blocked')).toBe(false);
      expect(candidate.manager.hasRun('press-other')).toBe(false);
      connection.abort();
      registry = parseExternalMcpRegistry('{}');
      await expect(abandoned).resolves.toMatchObject({ ok: false });
      await candidate.service.closeRun('owner');
      await expect(noAccess).resolves.toMatchObject({ ok: false, message: expect.stringContaining('权限') });
      await expect(before).resolves.toMatchObject({ ok: true });
      expect(await replay).toEqual(await before);
      expect(candidate.start).toHaveBeenCalledTimes(2);
      expect(candidate.ops.getKv(cuaLeaseKey)).toMatchObject({ runId: 'first' });
      expect(disconnected.markTainted).not.toHaveBeenCalled();
      expect(revoked.markTainted).not.toHaveBeenCalled();
      await candidate.service.closeRun('first');
      await expect(after).resolves.toMatchObject({ ok: true });
      expect(candidate.start).toHaveBeenCalledTimes(3);
      expect(candidate.ops.getKv(cuaLeaseKey)).toMatchObject({ runId: 'last' });
    } finally { await candidate.close(); }
  });

  it.each(['emergency stop', 'unconfirmed shutdown'] as const)(
    'settles queued observations without another launch during %s', async event => {
      const candidate = await fixture();
      const view = { bundleId: calculator };
      try {
        await expect(candidate.run('owner').call('own', 'observe_window', view)).resolves.toMatchObject({ ok: true });
        const next = candidate.run('next');
        const waiting = next.call('wait', 'observe_window', view);
        await vi.waitFor(() => expect(candidate.manager.hasRun('next')).toBe(true));
        if (event === 'emergency stop') {
          const stopping = candidate.manager.stopForEmergency();
          await expect(candidate.run('late').call('after-stop', 'observe_window', view)).resolves.toMatchObject({ ok: false });
          await stopping;
        } else {
          candidate.stop.mockRejectedValueOnce(new Error('Daemon still running'));
          await expect(candidate.service.closeRun('owner')).rejects.toThrow('has not been confirmed stopped');
          expect(candidate.ops.getKv(cuaLeaseKey)).toMatchObject({ runId: 'owner' });
          await expect(candidate.run('late').call('unconfirmed', 'observe_window', view)).resolves.toMatchObject({ ok: false });
          await candidate.service.closeRun('owner');
        }
        await expect(waiting).resolves.toMatchObject({ ok: false });
        expect(next.markTainted).not.toHaveBeenCalled();
        expect(candidate.start).toHaveBeenCalledOnce();
      } finally { await candidate.close(); }
    });

  it('gives only native observation the Pi Run timeout in the generated Bridge extension', () => {
    const extension = buildPiWorkspaceExtension(['call_tool', 'find_tools', 'read_file'], 'ready', 114_000);
    expect(extension).toContain("tool === 'call_tool' && args?.name === 'pegas-cua__observe_window'");
    expect(extension).toContain('req.setTimeout(canWaitForDesktop ? 114000 : mcpRoute ? 35000 : 12000,');
  });

  it.skipIf(!process.env.PEGAS_TEST_REAL_PI)('completes two real Pi tasks without interleaving native actions', async () => {
    const candidate = await fixture();
    const config = loadConfig({ PEGAS_HOME: candidate.directory, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
    const tasks = new TaskRepository(candidate.db, new PrivacyMasker());
    const projects = new ProjectRepository(candidate.db);
    const settings = new SettingsService(candidate.ops, {});
    const executors = new ExecutorRegistry();
    executors.register(createPiRpcAdapter(process.env.PEGAS_TEST_REAL_PI!));
    const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, new MemoryRepository(candidate.db), tasks);
    bridge.setExternalMcp(candidate.manager, candidate.registry);
    const sse = new SseHub();
    const runs = new RunManager({
      stores: { projects, tasks, ops: candidate.ops, settings },
      runtime: { config, executors, bridge },
      control: { sse },
    });
    const emergency = new EmergencyStop({ config, ops: candidate.ops, tasks, sse, bridge, runs, restoreQueue() {} });
    const ownerMayPress = Promise.withResolvers<void>();
    const calls = new Map<string, number>();
    const errors: unknown[] = [];
    const model = createServer((req, res) => {
      void (async () => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const input = JSON.parse(body);
        const owner = JSON.stringify(input.messages).includes('Native sequence alpha');
        const task = owner ? 'alpha' : 'beta';
        const step = (calls.get(task) ?? 0) + 1;
        calls.set(task, step);
        const previous = JSON.stringify(input.messages.at(-1));
        if (step === 2 || step === 4) expect(previous).toContain('Visible heading');
        if (step === 3) expect(previous).toContain('Calculator button sent');
        if (owner && step === 2) await ownerMayPress.promise;
        const press = step === 2;
        const finished = step === 4;
        expect(step).toBeLessThanOrEqual(4);
        const delta = finished ? { content: `Verified native sequence ${task}.` } : {
          tool_calls: [{ index: 0, id: 'call_' + randomUUID().replaceAll('-', ''), type: 'function', function: {
            name: 'call_tool', arguments: JSON.stringify({
              name: 'pegas-cua__' + (press ? 'press_calculator_button' : 'observe_window'),
              arguments: { bundleId: calculator, ...(press ? { windowId, button: digit } : {}) },
            }),
          } }],
        };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const choice of [{ delta: { role: 'assistant' }, finish_reason: null }, { delta, finish_reason: null },
          { delta: {}, finish_reason: finished ? 'stop' : 'tool_calls' }]) {
          res.write(`data: ${JSON.stringify({ id: 'native-fixture', object: 'chat.completion.chunk', created: 1,
            model: input.model, choices: [{ index: 0, ...choice }] })}\n\n`);
        }
        res.end('data: [DONE]\n\n');
      })().catch(error => {
        errors.push(error);
        res.destroy();
      });
    });
    try {
      await bridge.start();
      model.listen(0, '127.0.0.1');
      await once(model, 'listening');
      settings.update({ protocol: 'openai-chat', baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
        apiKey: 'local-fixture', model: 'gpt-4o-mini', approvalPolicy: 'ask' });
      for (const name of ['alpha', 'beta']) {
        const title = `Native sequence ${name}`;
        const now = new Date().toISOString();
        const task = TaskSchema.parse({ id: `native-${name}`, title, intent: title, projectId: null, executorId: 'pi',
          status: 'running', activeRunId: `run-${name}`, workspaceMode: { kind: 'none' }, clarifiedGoal: null,
          mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now });
        tasks.insertTask(task);
        await runs.startRun(task, task.activeRunId!);
        if (name === 'alpha') await vi.waitFor(() => {
          expect(errors).toEqual([]);
          expect(calls.get('alpha')).toBe(2);
        }, { timeout: 4000 });
      }
      await vi.waitFor(() => expect(candidate.manager.hasRun('run-beta')).toBe(true), { timeout: 4000 });
      expect(candidate.start).toHaveBeenCalledOnce();
      expect(candidate.ops.getKv(cuaLeaseKey)).toMatchObject({ runId: 'run-alpha' });
      expect(calls.get('beta')).toBe(1);
      ownerMayPress.resolve();
      await vi.waitFor(async () => {
        for (const name of ['alpha', 'beta']) {
          expect(tasks.getTask(`native-${name}`)?.status, JSON.stringify(tasks.getRun(`run-${name}`))).toBe('completed');
        }
        expect(candidate.ops.getKv(cuaLeaseKey)).toBeNull();
      }, { timeout: 8000 });
      const oneRun = ['check_permissions', 'list_windows', 'get_window_state', 'click', 'list_windows', 'get_window_state'];
      expect((await candidate.requests()).map(request => request.name)).toEqual([...oneRun, ...oneRun]);
      expect(candidate.start).toHaveBeenCalledTimes(2);
      expect(errors).toEqual([]);
    } finally {
      ownerMayPress.resolve();
      try {
        emergency.stop();
        await emergency.whenIdle();
        await bridge.close();
      } finally {
        model.closeAllConnections();
        if (model.listening) await new Promise<void>(resolve => model.close(() => resolve()));
        await candidate.close();
      }
    }
  }, 20_000);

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
