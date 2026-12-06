import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSetupDoctor } from '../desktop/src/setup-doctor.js';
import { isSupportedCuaDriverVersion, parseCuaDriverCliVersion } from '../server/src/mcp/cua-daemon.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(installed = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-setup-')));
  roots.push(root);
  const app = join(root, 'CuaDriver.app');
  const binary = join(app, 'Contents', 'MacOS', 'cua-driver');
  if (installed) {
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(binary, '');
  }
  return { app, binary, root };
}

function permissionReport(binary: string, accessibility: boolean, screenRecording: boolean,
  attribution = 'driver-daemon', bundleId = 'com.trycua.driver') {
  return JSON.stringify({
    daemon_running: false, direct_capture_status: 'not_checked',
    accessibility, screen_recording: screenRecording,
    source: { attribution, bundle_id: bundleId, executable: binary },
  });
}

describe('DSK-04 Setup Doctor', () => {
  it('exposes only the opted-in preload IPC operations and keeps status and explicit grant separate', async () => {
    const source = readFileSync(new URL('../desktop/src/preload.ts', import.meta.url), 'utf8');
    const preload = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    const invoke = vi.fn(async (channel: string) => ({ channel }));
    function load(setupDoctor: boolean) {
      let desktop: { setupDoctor?: { status: () => Promise<unknown>; grant: () => Promise<unknown> } } = {};
      runInNewContext(preload, {
        process: { platform: 'darwin' },
        require: () => ({
          contextBridge: { exposeInMainWorld: (_key: string, api: typeof desktop) => { desktop = api; } },
          ipcRenderer: { sendSync: () => ({ setupDoctor }), invoke },
        }),
      });
      return desktop.setupDoctor;
    }
    expect(load(false)).toBeUndefined();
    const doctor = load(true);
    expect(invoke).not.toHaveBeenCalled();
    await doctor?.status();
    expect(invoke.mock.calls).toEqual([['pegas:setup-status']]);
    await doctor?.grant();
    expect(invoke.mock.calls).toEqual([['pegas:setup-status'], ['pegas:setup-grant']]);
  });

  it('reports an absent standalone app without invoking any program', async () => {
    const { app } = fixture(false);
    const run = vi.fn();
    const doctor = createSetupDoctor(app, run);
    expect(await doctor.status()).toEqual({ state: 'missing' });
    expect(await doctor.grant()).toEqual({ state: 'missing' });
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects an escaping CLI symlink before invoking any program', async () => {
    const { app, binary, root } = fixture();
    const outside = join(root, 'fake');
    writeFileSync(outside, '');
    rmSync(binary);
    symlinkSync(outside, binary);
    const run = vi.fn();
    expect(await createSetupDoctor(app, run).status()).toEqual({ state: 'untrusted' });
    expect(run).not.toHaveBeenCalled();
  });

  it('requires the publisher signature and supported version before reading permissions', async () => {
    const { app, binary } = fixture();
    const run = vi.fn().mockRejectedValueOnce(new Error('signature mismatch'));
    expect(await createSetupDoctor(app, run).status()).toEqual({ state: 'untrusted' });
    expect(run.mock.calls[0]?.[0]).toBe('/usr/bin/codesign');
    expect(run.mock.calls[0]?.[1]).toContainEqual(expect.stringContaining('YCK386LBJ7'));
    expect(run).toHaveBeenCalledTimes(1);

    run.mockReset().mockResolvedValueOnce('').mockResolvedValueOnce('cua-driver 0.66.9');
    expect(await createSetupDoctor(app, run).grant()).toEqual({ state: 'incompatible' });
    expect(run.mock.calls.map(call => [call[0], call[1]])).toEqual([
      ['/usr/bin/codesign', expect.any(Array)], [binary, ['--version']],
    ]);
    run.mockReset().mockResolvedValueOnce('').mockResolvedValueOnce('cua-driver 1.0.0');
    expect(await createSetupDoctor(app, run).status()).toEqual({ state: 'incompatible' });
    expect(run).toHaveBeenCalledTimes(2);
    run.mockReset().mockResolvedValueOnce('').mockResolvedValueOnce('cua-driver 0.67.1').mockRejectedValueOnce(new Error('offline'));
    expect(await createSetupDoctor(app, run).status()).toEqual({ state: 'unknown', version: '0.67.1' });
  });

  it('keeps server CuaDaemon version compatibility aligned with Setup Doctor (>= 0.67.0 in 0.x)', () => {
    expect(isSupportedCuaDriverVersion('0.67.0')).toBe(true);
    expect(isSupportedCuaDriverVersion('0.67.1')).toBe(true);
    expect(isSupportedCuaDriverVersion('0.68.0')).toBe(true);
    expect(isSupportedCuaDriverVersion('0.66.9')).toBe(false);
    expect(isSupportedCuaDriverVersion('1.0.0')).toBe(false);
    expect(isSupportedCuaDriverVersion('0.67.0-beta.1')).toBe(false);

    expect(parseCuaDriverCliVersion('cua-driver 0.67.0\n')).toBe('0.67.0');
    expect(parseCuaDriverCliVersion('cua-driver 0.67.1')).toBe('0.67.1');
    expect(parseCuaDriverCliVersion('cua-driver 0.68.2')).toBe('0.68.2');
    expect(parseCuaDriverCliVersion('cua-driver 0.66.9')).toBeUndefined();
    expect(parseCuaDriverCliVersion('cua-driver 1.0.0')).toBeUndefined();
    expect(parseCuaDriverCliVersion('other 0.67.0')).toBeUndefined();
  });

  it('reads two permissions only from the pinned app identity, including a status-only helper', async () => {
    const { app, binary, root } = fixture();
    const differentCli = join(root, 'other-driver');
    writeFileSync(differentCli, '');
    const run = vi.fn().mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === '--version') return 'cua-driver 0.67.0';
      if (args[0] === '--verify') return '';
      return response;
    });
    let response = permissionReport(binary, true, false);
    const doctor = createSetupDoctor(app, run);
    expect(await doctor.status()).toEqual({
      state: 'missing_permissions', version: '0.67.0', accessibility: true, screenRecording: false,
    });
    response = permissionReport(binary, true, true);
    expect(await doctor.status()).toEqual({ state: 'granted', version: '0.67.0', accessibility: true, screenRecording: true });
    for (const unexpected of [
      permissionReport(binary, true, true, 'caller'),
      permissionReport(binary, true, true, 'driver-daemon', 'com.pegas.desktop'),
      permissionReport(differentCli, true, true),
      JSON.stringify({ status: 'unknown', next_step: 'untrusted instructions' }),
      '{invalid',
    ]) {
      response = unexpected;
      expect(await doctor.status()).toEqual({ state: 'unknown', version: '0.67.0' });
    }
    expect(run.mock.calls.some(call => call[1].includes('grant'))).toBe(false);
  });

  it('coalesces explicit authorization and rechecks actual permissions after the guide times out', async () => {
    const { app, binary } = fixture();
    let granted = false;
    const run = vi.fn().mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === '--verify') return '';
      if (args[0] === '--version') return 'cua-driver 0.67.0';
      if (args[1] === 'grant') {
        granted = true;
        throw new Error('guide timed out');
      }
      return permissionReport(binary, granted, granted);
    });
    const doctor = createSetupDoctor(app, run);
    const before = await doctor.status();
    expect(before.state).toBe('missing_permissions');
    const first = doctor.grant();
    expect(doctor.grant()).toBe(first);
    expect(await first).toEqual({ state: 'granted', version: '0.67.0', accessibility: true, screenRecording: true });
    expect((await doctor.status()).state).toBe('granted');
    expect(run.mock.calls.filter(call => call[1].includes('grant'))).toEqual([
      [binary, ['permissions', 'grant'], expect.any(Number), expect.any(AbortSignal)],
    ]);
    // macOS may still need to repair direct capture after both TCC grants read as true.
    expect((await doctor.grant()).state).toBe('granted');
    expect(run.mock.calls.filter(call => call[1].includes('grant'))).toHaveLength(2);
    expect(run.mock.calls.at(-1)?.[1]).toEqual(['permissions', 'status', '--json']);
    doctor.close();
    expect(run.mock.calls.at(-1)?.[3].aborted).toBe(true);
  });
});
