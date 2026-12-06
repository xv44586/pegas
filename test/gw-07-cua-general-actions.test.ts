import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cuaRequest, normalizeCuaConfig } from '../server/src/mcp/cua-policy.js';
import { cuaActionKey } from '../server/src/mcp/cua-receipt.js';
import { CuaService, cuaDesktopOccupied } from '../server/src/mcp/cua-service.js';
import { ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { parseExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { ExternalMcpRun } from '../server/src/mcp/external-mcp-run.js';
import { ManagedMcpStdio } from '../server/src/mcp/managed-stdio.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';

const calculator = 'com.apple.calculator';
const notes = 'com.apple.Notes';
const digitToken = 's1234abcd:2';
const copyToken = 's1234abcd:3';
const newNoteToken = 's1234abcd:4';
const checkboxToken = 's1234abcd:5';
const windowId = 71;
const pid = 52;
const signal = new AbortController().signal;
const live = () => {};

async function createCuaFixture(options: {
  calculatorButtons?: boolean;
  allowActions?: boolean;
  refusal?: 'stale' | 'unknown';
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pegas-cua-actions-'));
  const journal = join(directory, 'mcp.jsonl');
  const responses: Record<string, unknown> = {
    check_permissions: {
      accessibility: true,
      source: { attribution: 'driver-daemon', bundle_id: 'com.trycua.driver', responsible_pid: 44 },
    },
    list_windows: { windows: [{ pid, window_id: windowId, layer: 0, title: 'Notes' }] },
    get_window_state: {
      pid,
      window_id: windowId,
      ui_tree_revision: 11,
      elements: [
        { role: 'AXTextField', subrole: 'AXSecureTextField', label: 'secret-passphrase', actions: ['AXPress'], element_token: 's1234abcd:9' },
        { role: 'AXRow', label: 'private-row-content' },
        { role: 'AXStaticText', title: 'Workspace Notes' },
        { role: 'AXButton', label: '4', actions: ['AXPress'], element_token: digitToken },
        { role: 'AXButton', label: 'Copy', actions: ['AXPress'], element_token: copyToken },
        { role: 'AXButton', title: 'New Note', actions: ['AXPress'], element_token: newNoteToken },
        { role: 'AXCheckBox', title: 'Pin Note', actions: ['AXPress'], element_token: checkboxToken },
      ],
      observations: [{ role: 'AXStaticText', value: '\u200e42' }],
    },
    click: options.refusal === 'stale'
      ? { status: 'refused', refusal: { code: 'stale_element_token' } }
      : { path: 'ax', verified: false, effect: 'confirmed' },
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
        result = {
          content: [],
          structuredContent: payload,
          isError: payload === undefined || (${options.refusal !== undefined} && request.params.name === 'click'),
        };
      }
      console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
    });
  `);
  const db = new TransactionManager(join(directory, 'pegas.db'));
  const ops = new OpsRepository(db);
  const start = vi.fn(async (_bundle: string, _allowButtons: boolean, _signal: AbortSignal, _recordDaemon: (pgid: number) => void,
    recordProxy: (pgid: number) => void) => new ManagedMcpStdio(process.execPath, [script], { cua: true, beforeLaunch: recordProxy }));
  const stop = vi.fn(async () => {});
  const runningPids = vi.fn(async () => [pid]);
  const service = new CuaService(ops, true, () => ({ start, stop, pgid: undefined, pid: 44 }), runningPids);
  const manager = new ExternalMcpManager(undefined, undefined, service);
  const registry = parseExternalMcpRegistry(JSON.stringify({
    version: 3,
    cua: {
      apps: [calculator, notes, 'com.apple.Passwords'],
      calculatorButtons: options.calculatorButtons ?? false,
      allowActions: options.allowActions ?? true,
    },
    profiles: { general: { mcp: ['pegas-cua'] } },
  }));
  const cuaTransport = registry.servers.get('pegas-cua')!.transport;
  if (cuaTransport.kind !== 'cua') throw new Error('Expected CUA transport.');

  const run = (runId: string, mayControlCua = () => true, taskId = runId) => {
    const markTainted = vi.fn();
    const scope = new ExternalMcpRun(manager, registry, {
      runId, taskId, profile: 'general', reserve: live, assertRunning: live, mayControlCua, markTainted,
    });
    return {
      scope,
      markTainted,
      find: (callId: string) => scope.run({ callId, tool: 'find_tools', args: { query: 'pegas-cua' } }, live, signal),
      call: (callId: string, tool: string, args: Record<string, unknown>) => scope.run({
        callId, tool: 'call_tool', args: { name: 'pegas-cua__' + tool, arguments: args },
      }, live, signal),
    };
  };

  return {
    ops,
    service,
    config: cuaTransport.config,
    start,
    run,
    requests: async () => (await readFile(journal, 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
    close: async () => {
      try { await service.stopForEmergency(); } finally {
        db.close();
        await rm(directory, { force: true, recursive: true });
      }
    },
  };
}

describe.skipIf(process.platform === 'win32')('GW-07 general CUA perform_action end-to-end', () => {
  it('enforces policy allowlist, blocked apps, and L0 mayPress boundaries for perform_action', () => {
    const config = normalizeCuaConfig({ apps: [notes, 'com.apple.keychainaccess'], allowActions: true });
    expect(config).toEqual({ apps: [notes], calculatorButtons: false, allowActions: true });
    expect(cuaRequest(config!, 'perform_action', { bundleId: notes, windowId, button: newNoteToken }, () => true))
      .toEqual({ kind: 'press', scope: 'action', bundleId: notes, windowId, button: newNoteToken });
    expect(cuaRequest(config!, 'perform_action', { bundleId: notes, windowId, button: newNoteToken }, () => false))
      .toBeUndefined();
    expect(cuaRequest(config!, 'perform_action', { bundleId: 'com.apple.Safari', windowId, button: newNoteToken }, () => true))
      .toBeUndefined();
    const readOnly = normalizeCuaConfig({ apps: [notes], allowActions: false })!;
    expect(cuaRequest(readOnly, 'perform_action', { bundleId: notes, windowId, button: newNoteToken }, () => true))
      .toBeUndefined();
  });

  it('executes observe -> perform_action -> re-observe -> second perform_action on a non-Calculator app without wedging in cua_review', async () => {
    const f = await createCuaFixture({ allowActions: true, calculatorButtons: false });
    try {
      const r = f.run('run-notes', () => true, 'task-notes');
      const tools = await r.find('discover');
      expect(tools).toMatchObject({
        ok: true,
        data: [
          { name: 'pegas-cua__observe_window' },
          { name: 'pegas-cua__perform_action' },
        ],
      });

      // 1. Observe non-Calculator window and verify safe button tokens are emitted (and secure fields stripped).
      const firstView = await f.service.call('run-notes', f.config, 'observe_window', { bundleId: notes }, signal, live, () => true, 'task-notes');
      expect(firstView).toMatchObject({ ok: true });
      if (!firstView.ok) throw new Error('Expected observe_window to succeed');
      expect(f.start).toHaveBeenCalledWith(notes, true, expect.anything(), expect.any(Function), expect.any(Function));
      const parsedView = JSON.parse(firstView.content) as { windowId: number; display?: string[]; elements: Array<{ role: string; label: string; button?: string }> };
      expect(parsedView.display).toBeUndefined();
      expect(parsedView.elements).toEqual(expect.arrayContaining([
        { role: 'AXStaticText', label: 'Workspace Notes' },
        { role: 'AXButton', label: 'New Note', button: newNoteToken },
        { role: 'AXButton', label: 'Copy', button: copyToken },
        { role: 'AXCheckBox', label: 'Pin Note', button: checkboxToken },
      ]));
      expect(firstView.content).not.toContain('secret-passphrase');
      expect(firstView.content).not.toContain('private-row-content');

      // 2. Execute perform_action on New Note via CuaService.call()
      const firstPress = await f.service.call('run-notes', f.config, 'perform_action', {
        bundleId: notes, windowId, button: newNoteToken,
      }, signal, live, () => true, 'task-notes');
      expect(firstPress).toEqual({
        ok: true,
        content: 'UI action sent. Observe the window to verify the result.',
        risk: 'local_ui',
      });
      expect(f.ops.getKv(cuaActionKey('task-notes'))).toEqual({
        runId: 'run-notes', pid, windowId, state: 'acknowledged',
      });

      // 3. Attempting another perform_action before re-observing MUST be blocked by cua_review.
      const blockedSecond = await f.service.call('run-notes', f.config, 'perform_action', {
        bundleId: notes, windowId, button: checkboxToken,
      }, signal, live, () => true, 'task-notes');
      expect(blockedSecond).toEqual({ ok: false, state: 'cua_review' });

      // 4. Re-observing the same non-Calculator window MUST clear cuaActionKey (no permanent wedge).
      const verifyView = await f.service.call('run-notes', f.config, 'observe_window', { bundleId: notes }, signal, live, () => true, 'task-notes');
      expect(verifyView).toMatchObject({ ok: true });
      expect(f.ops.getKv(cuaActionKey('task-notes'))).toBeNull();

      // 5. A second perform_action on a different control (AXCheckBox) succeeds after re-observation.
      const secondPress = await r.call('press-checkbox', 'perform_action', {
        bundleId: notes, windowId, button: checkboxToken,
      });
      expect(secondPress).toMatchObject({ ok: true, data: { risk: 'local_ui', taintsRun: true } });
      expect(r.scope.receipt('press-checkbox')).toMatchObject({
        ok: true,
        outputPreview: '已向本机应用发送界面操作。',
      });
      expect(r.markTainted).toHaveBeenCalledWith({ serverId: 'pegas-cua', tool: 'perform_action' });

      // 6. Verify click payload sent to CuaDriver
      const clickRequests = (await f.requests()).filter(req => req.name === 'click');
      expect(clickRequests.map(req => req.arguments.element_token)).toEqual([newNoteToken, checkboxToken]);
    } finally {
      await f.close();
    }
  });

  it('keeps press_calculator_button restricted to calculator controls while allowing perform_action on general controls', async () => {
    const f = await createCuaFixture({ allowActions: true, calculatorButtons: true });
    try {
      const view = await f.service.call('run-calc', f.config, 'observe_window', { bundleId: calculator }, signal, live, () => true, 'task-calc');
      expect(view).toMatchObject({ ok: true });

      // press_calculator_button MUST still reject non-calculator 'Copy' button
      const badCalcPress = await f.service.call('run-calc', f.config, 'press_calculator_button', {
        bundleId: calculator, windowId, button: copyToken,
      }, signal, live, () => true, 'task-calc');
      expect(badCalcPress).toEqual({ ok: false, state: 'failed' });

      // Re-observe and press valid calculator digit via press_calculator_button
      await expect(f.service.call('run-calc', f.config, 'observe_window', { bundleId: calculator }, signal, live, () => true, 'task-calc'))
        .resolves.toMatchObject({ ok: true });
      const goodCalcPress = await f.service.call('run-calc', f.config, 'press_calculator_button', {
        bundleId: calculator, windowId, button: digitToken,
      }, signal, live, () => true, 'task-calc');
      expect(goodCalcPress).toEqual({
        ok: true,
        content: 'Calculator button sent. Observe the window to verify the result.',
        risk: 'local_ui',
      });

      // Re-observe clears cua_review and allows perform_action on 'Copy'
      await expect(f.service.call('run-calc', f.config, 'observe_window', { bundleId: calculator }, signal, live, () => true, 'task-calc'))
        .resolves.toMatchObject({ ok: true });
      expect(f.ops.getKv(cuaActionKey('task-calc'))).toBeNull();
      const generalPress = await f.service.call('run-calc', f.config, 'perform_action', {
        bundleId: calculator, windowId, button: copyToken,
      }, signal, live, () => true, 'task-calc');
      expect(generalPress).toMatchObject({ ok: true, risk: 'local_ui' });
    } finally {
      await f.close();
    }
  });

  it('blocks perform_action and omits button tokens when mayPress is false (L0 boundary)', async () => {
    const downgraded = await createCuaFixture({ allowActions: true });
    try {
      const view = await downgraded.service.call('run-l0', downgraded.config, 'observe_window', { bundleId: notes }, signal, live, () => false, 'task-l0');
      expect(view).toMatchObject({ ok: true });
      if (view.ok) expect(view.content).not.toContain(newNoteToken);
      expect(downgraded.start).toHaveBeenCalledWith(notes, false, expect.anything(), expect.any(Function), expect.any(Function));
      const denied = await downgraded.service.call('run-l0', downgraded.config, 'perform_action', {
        bundleId: notes, windowId, button: newNoteToken,
      }, signal, live, () => false, 'task-l0');
      expect(denied).toEqual({ ok: false, state: 'failed' });
    } finally {
      await downgraded.close();
    }
  });

  it('clears pending action on stale_element_token refusal so the Run can re-observe and retry', async () => {
    const stale = await createCuaFixture({ allowActions: true, refusal: 'stale' });
    try {
      await expect(stale.service.call('run-stale', stale.config, 'observe_window', { bundleId: notes }, signal, live, () => true, 'task-stale'))
        .resolves.toMatchObject({ ok: true });
      await expect(stale.service.call('run-stale', stale.config, 'perform_action', {
        bundleId: notes, windowId, button: newNoteToken,
      }, signal, live, () => true, 'task-stale')).resolves.toEqual({ ok: false, state: 'cua_stale' });
      expect(stale.ops.getKv(cuaActionKey('task-stale'))).toBeNull();
    } finally {
      await stale.close();
    }
  });

  it('keeps cua_review locked after an unacknowledged/unknown perform_action failure even if re-observed', async () => {
    const ambiguous = await createCuaFixture({ allowActions: true, refusal: 'unknown' });
    try {
      await expect(ambiguous.service.call('run-amb', ambiguous.config, 'observe_window', { bundleId: notes }, signal, live, () => true, 'task-amb'))
        .resolves.toMatchObject({ ok: true });
      await expect(ambiguous.service.call('run-amb', ambiguous.config, 'perform_action', {
        bundleId: notes, windowId, button: newNoteToken,
      }, signal, live, () => true, 'task-amb')).resolves.toEqual({ ok: false, state: 'unknown' });
      expect(ambiguous.ops.getKv(cuaActionKey('task-amb'))).toEqual({ runId: 'run-amb', pid, windowId });
      await vi.waitFor(() => expect(cuaDesktopOccupied(ambiguous.ops)).toBe(false));
      await expect(ambiguous.service.call('run-amb', ambiguous.config, 'observe_window', { bundleId: notes }, signal, live, () => true, 'task-amb'))
        .resolves.toMatchObject({ ok: true });
      // Still unacknowledged, so cuaActionKey MUST NOT be cleared automatically
      expect(ambiguous.ops.getKv(cuaActionKey('task-amb'))).toEqual({ runId: 'run-amb', pid, windowId });
    } finally {
      await ambiguous.close();
    }
  });
});
