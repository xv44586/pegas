import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSetupDoctor } from '../desktop/src/setup-doctor.js';
import { isSupportedCuaDriverVersion, parseCuaDriverCliVersion } from '../packages/contracts/src/desktop-setup.js';
import { CuaDaemon } from '../server/src/mcp/cua-daemon.js';
import { ExternalMcpClient } from '../server/src/mcp/mcp-client.js';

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

    run.mockReset().mockResolvedValueOnce('').mockResolvedValueOnce('cua-driver 0.67.1');
    expect(await createSetupDoctor(app, run, true).status()).toEqual({ state: 'incompatible' });
    expect(run).toHaveBeenCalledTimes(2);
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

  it('checks and requests permissions from the exact bundled app without starting a global daemon', async () => {
    const { root } = fixture(false);
    const app = join(root, 'Pegas.app', 'Contents', 'Helpers', 'CuaDriver.app');
    const binary = join(app, 'Contents', 'MacOS', 'cua-driver');
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(binary, '');
    let accessibility = false;
    let reportExecutable = binary;
    const resultFiles: string[] = [];
    const run = vi.fn(async (program: string, args: string[]) => {
      if (args[0] === '--verify') return '';
      if (args[0] === '--version') return 'cua-driver 0.67.0';
      expect(program).toBe('/usr/bin/open');
      if (!args.includes('--result-file')) return '';
      expect(args).toContain(app);
      expect(args).toContain('__permissions-host-request');
      const resultFile = args[args.indexOf('--result-file') + 1]!;
      resultFiles.push(resultFile);
      expect(statSync(resultFile).mode & 0o777).toBe(0o600);
      writeFileSync(resultFile, JSON.stringify({ structuredContent: JSON.parse(permissionReport(reportExecutable, accessibility, false)) }));
      return '';
    });
    const doctor = createSetupDoctor(app, run, true);
    const launches = () => run.mock.calls.filter(([, args]) => args.includes('__permissions-host-request'));
    expect(await doctor.status()).toMatchObject({ state: 'missing_permissions', accessibility: false });
    expect(launches()).toHaveLength(1);
    expect(launches()[0]?.[1]).toContain('--status-only');

    expect(await doctor.grant()).toMatchObject({ state: 'missing_permissions' });
    expect(launches().filter(([, args]) => !args.includes('--status-only'))).toHaveLength(1);
    expect(run).toHaveBeenCalledWith('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'],
      expect.any(Number), expect.any(AbortSignal));
    accessibility = true;
    expect(await doctor.grant()).toMatchObject({ state: 'missing_permissions', accessibility: true, screenRecording: false });
    expect(run).toHaveBeenCalledWith('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'],
      expect.any(Number), expect.any(AbortSignal));
    expect(run.mock.calls.some(([, args]) => args.includes('permissions'))).toBe(false);

    reportExecutable = join(root, 'other-copy');
    writeFileSync(reportExecutable, '');
    expect(await doctor.status()).toEqual({ state: 'unknown', version: '0.67.0' });
    expect(resultFiles.every(path => !existsSync(path))).toBe(true);
    doctor.close();
  });

  it('fails closed when the packaged driver is missing', async () => {
    const { root } = fixture(false);
    const app = join(root, 'Pegas.app', 'Contents', 'Helpers', 'CuaDriver.app');
    const run = vi.fn();
    expect(await createSetupDoctor(app, run, true).grant()).toEqual({ state: 'missing' });
    expect(run).not.toHaveBeenCalled();
    const daemon = new CuaDaemon(root, app);
    const beforeLaunch = vi.fn();
    await expect(daemon.start('com.apple.calculator', false, AbortSignal.timeout(2_000), beforeLaunch, beforeLaunch))
      .rejects.toMatchObject({ code: 'ENOENT' });
    expect(beforeLaunch).not.toHaveBeenCalled();
  });

  const bundledFixture = process.env.PEGAS_TEST_BUNDLED_CUA_APP;
  it.skipIf(process.platform !== 'darwin' || !bundledFixture)('verifies permissions and the private daemon from the signed packaged helper', async () => {
    const app = realpathSync(bundledFixture!);
    const directory = mkdtempSync('/tmp/pegas-cua-');
    roots.push(directory);
    const doctor = createSetupDoctor(app, undefined, true);
    const daemon = new CuaDaemon(directory, app);
    const client = new ExternalMcpClient({ name: 'Pegas packaged driver test', version: '1.0.0' });
    const group = vi.fn();
    const proxy = vi.fn();
    const signal = AbortSignal.timeout(15_000);
    let transport: Awaited<ReturnType<CuaDaemon['start']>> | undefined;
    try {
      const observed = await doctor.status();
      expect(['granted', 'missing_permissions']).toContain(observed.state);
      transport = await daemon.start('com.apple.calculator', false, signal, group, proxy);
      await client.connect(transport, { signal, timeout: 2_000 });
      const permissions = await client.callTool({ name: 'check_permissions', arguments: { prompt: false } }, undefined, { signal, timeout: 2_000 });
      expect(permissions.structuredContent).toMatchObject({ source: { attribution: 'driver-daemon',
        responsible_pid: daemon.pid, executable: join(app, 'Contents', 'MacOS', 'cua-driver') } });
      expect(group).toHaveBeenCalledExactlyOnceWith(daemon.pgid, expect.stringMatching(/^[a-f0-9]{64}$/));
      expect(proxy).toHaveBeenCalledExactlyOnceWith(transport.pgid);
    } finally {
      doctor.close();
      await Promise.all([daemon.stop(), transport?.close()]);
    }
  }, 20_000);

  it.skipIf(process.platform !== 'darwin' || !bundledFixture || !existsSync('/Applications/CuaDriver.app'))
    ('recovers a prior standalone daemon from the packaged runtime using its recorded group and manifest', async () => {
      const directory = mkdtempSync('/tmp/pegas-cua-');
      roots.push(directory);
      const oldDriver = new CuaDaemon(directory);
      const packagedDriver = new CuaDaemon(directory, realpathSync(bundledFixture!));
      const recorded = vi.fn<(group: number, hash: string) => void>();
      try {
        await oldDriver.start('com.apple.calculator', false, AbortSignal.timeout(8_000), recorded, vi.fn());
        const [[group, hash]] = recorded.mock.calls;
        const verifyLease = vi.fn();
        await packagedDriver.recoverPrevious(group, hash, verifyLease);
        expect(verifyLease).toHaveBeenCalled();
        expect(existsSync(directory)).toBe(false);
      } finally {
        await oldDriver.stop();
      }
    }, 15_000);
});
