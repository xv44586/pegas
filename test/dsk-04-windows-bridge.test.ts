import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { getBridgeAddress } from '../server/src/bridge/transport.js';
import { loadConfig } from '../server/src/config.js';

it('derives one named pipe per Windows data directory and keeps the Unix socket address', () => {
  const home = mkdtempSync(join(tmpdir(), 'p-bridge-'));
  const other = mkdtempSync(join(tmpdir(), 'p-bridge-'));
  try {
    const windows = getBridgeAddress(home, 'win32');
    expect(windows).toMatch(/^\\\\\.\\pipe\\pegas-[a-f0-9]{64}$/);
    expect(getBridgeAddress(join(home, '.'), 'win32')).toBe(windows);
    expect(getBridgeAddress(other, 'win32')).not.toBe(windows);
    expect(getBridgeAddress(home, 'linux')).toBe(join(home, 'run-bridge.sock'));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('reuses only the correct short alias and leaves a conflicting entry intact', () => {
  const root = mkdtempSync('/tmp/pegas-bridge-test-');
  const home = join(root, '目录'.repeat(30));
  let alias: string | undefined;
  try {
    mkdirSync(home);
    const address = getBridgeAddress(home);
    alias = dirname(address);
    expect(Buffer.byteLength(address)).toBeLessThanOrEqual(103);
    expect(readlinkSync(alias)).toBe(realpathSync.native(home));
    expect(getBridgeAddress(home)).toBe(address);

    const longSpelling = join(root, '别名'.repeat(30));
    symlinkSync(root, longSpelling);
    expect(getBridgeAddress(longSpelling)).toBe(join(realpathSync.native(root), 'run-bridge.sock'));

    unlinkSync(alias);
    writeFileSync(alias, 'keep this entry');
    expect(() => getBridgeAddress(home)).toThrow('alias has an unexpected target');
    unlinkSync(alias);
    symlinkSync(root, alias);
    expect(() => getBridgeAddress(home)).toThrow('alias has an unexpected target');
    expect(readlinkSync(alias)).toBe(root);
  } finally {
    if (alias) rmSync(alias, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'win32' && process.env.PEGAS_TEST_WINDOWS_PACKAGE === '1')('starts the packaged desktop backend and protects its data directory', async () => {
  const home = mkdtempSync(join(tmpdir(), 'p-desktop-'));
  const leases = createServer().listen(0, '127.0.0.1');
  await once(leases, 'listening');
  const { port } = leases.address() as AddressInfo;
  await new Promise<void>((done) => leases.close(() => done()));
  const appDir = join(process.cwd(), 'desktop', 'release', 'win-unpacked');
  const prefix = `http://127.0.0.1:${port}`;
  const token = 'desktop-smoke-token';
  const env = {
    ...process.env, ELECTRON_RUN_AS_NODE: '1', PEGAS_HOME: home, PEGAS_PORT: String(port),
    PEGAS_HOST: '127.0.0.1', PEGAS_API_TOKEN: token, PEGAS_TELEGRAM_BOT_TOKEN: '',
    PEGAS_TELEGRAM_ALLOWED_USER_ID: '',
  };
  const entry = join(appDir, 'resources', 'server', 'dist', 'index.mjs');
  const children: Array<{ stop: () => Promise<void> }> = [];
  function start(backendPort: string) {
    const child = spawn(join(appDir, 'Pegas.exe'), [entry], {
      cwd: appDir, env: { ...env, PEGAS_PORT: backendPort }, windowsHide: true,
    });
    const done = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    children.push({ async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done;
    } });
    return { done, readStderr: () => stderr };
  }
  try {
    const owner = start(String(port));
    await vi.waitFor(async () => {
      expect(await (await fetch(prefix + '/healthz')).json()).toMatchObject({ schemaVersion: expect.any(Number) });
    }, { timeout: 10_000 });
    expect((await fetch(prefix + '/v1/settings')).status).toBe(401);
    const authenticated = () => fetch(prefix + '/v1/settings', { headers: { authorization: `Bearer ${token}` } });
    expect((await authenticated()).status).toBe(200);
    const socketPath = loadConfig(env).bridgeSocketPath;
    const actualStatus = await new Promise<number | undefined>((resolve, reject) => {
      const request = get({ socketPath, path: '/bridge/poll-steer', timeout: 2000 }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.on('error', reject).on('timeout', () => request.destroy(new Error('Bridge response timed out.')));
    });
    expect(actualStatus).toBe(401);
    const contender = start('0');
    expect((await Promise.race([contender.done, owner.done]))[0]).toBe(1);
    expect(contender.readStderr()).toContain('EADDRINUSE');
    expect((await authenticated()).status).toBe(200);
  } finally {
    await Promise.allSettled(children.map((child) => child.stop()));
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  }
}, 20_000);
