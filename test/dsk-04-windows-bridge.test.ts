import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createModelServer, get } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDesktopControl, sendEmergencyControl } from '../desktop/src/browser-setup.js';
import { configureLocalPiEnvironment } from '../desktop/src/packaged-pi-runtime.js';
import { getBridgeAddress } from '../server/src/bridge/transport.js';
import { loadConfig } from '../server/src/config.js';

it('gives local Windows a desktop control capability without a browser login menu', () => {
  const control = createDesktopControl('local', 'win32');
  expect(control.capability).toMatch(/^[a-f0-9]{64}$/);
  expect(control.browserLogin).toBe(false);
  expect(createDesktopControl('remote', 'win32')).toEqual({ capability: undefined, browserLogin: false });
  expect(createDesktopControl('local', 'darwin').browserLogin).toBe(true);
});

it('stages the same Pi resource for both desktop package targets', () => {
  const manifest = JSON.parse(readFileSync('desktop/package.json', 'utf8')) as {
    build: { extraResources: Array<{ from: string; to: string }> };
  };
  expect(manifest.build.extraResources).toContainEqual({ from: 'dist/pi-runtime', to: 'runtime/pi' });
});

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

it.runIf(process.platform === 'win32' && process.env.PEGAS_TEST_WINDOWS_PACKAGE === '1')(
  'starts the packaged Windows Pi backend and protects its data directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'p-desktop-'));
    const leases = createServer().listen(0, '127.0.0.1');
    await once(leases, 'listening');
    const { port } = leases.address() as AddressInfo;
    await new Promise<void>((done) => leases.close(() => done()));
    const appDir = join(process.cwd(), 'desktop', 'release', 'win-unpacked');
    const prefix = `http://127.0.0.1:${port}`;
    const token = 'desktop-smoke-token';
    const resourcesPath = join(appDir, 'resources');
    const executable = join(appDir, 'Pegas.exe');
    const answer = 'Reply from bundled Windows Pi.';
    const modelName = 'gpt-4o-mini';
    let modelRequests = 0;
    const model = createModelServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      req.resume();
      modelRequests++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [
        { delta: { role: 'assistant' }, finish_reason: null },
        { delta: { content: answer }, finish_reason: null },
        { delta: {}, finish_reason: 'stop' },
      ]) {
        res.write(`data: ${JSON.stringify({ id: 'windows-pi-fixture', object: 'chat.completion.chunk',
          created: 1, model: modelName, choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const modelBaseUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    const desktopControl = createDesktopControl('local');
    expect(desktopControl.capability).toBeTruthy();
    const env: NodeJS.ProcessEnv = {
      ...process.env, ELECTRON_RUN_AS_NODE: '1', PEGAS_HOME: home, PEGAS_PORT: String(port),
      PEGAS_HOST: '127.0.0.1', PEGAS_API_TOKEN: token, PEGAS_TELEGRAM_BOT_TOKEN: '',
      PEGAS_TELEGRAM_ALLOWED_USER_ID: '', PEGAS_V3_PI_RPC: undefined,
      pegas_v3_pi_rpc: '0',
      PEGAS_V3_PI_BIN: undefined, PEGAS_DESKTOP_BROWSER_SETUP: desktopControl.capability,
      PEGAS_LLM_BASE_URL: modelBaseUrl, PEGAS_LLM_API_KEY: 'local-model-fixture',
      PEGAS_LLM_MODEL: modelName, NODE_PATH: undefined, NODE_OPTIONS: undefined,
    };
    const entry = join(resourcesPath, 'server', 'dist', 'index.mjs');
    const children: Array<{ stop: () => Promise<void> }> = [];
    function start(backendPort: string) {
      const child = spawn(executable, [entry], {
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
      const nodeVersion = execFileSync(executable, ['-p', 'process.versions.node'], {
        encoding: 'utf8', env: { ELECTRON_RUN_AS_NODE: '1' }, timeout: 5_000, windowsHide: true,
      }).trim();
      configureLocalPiEnvironment(env, { packaged: true, resourcesPath, executable, nodeVersion });
      expect(env.PEGAS_V3_PI_ENTRY).toBeTruthy();
      const owner = start(String(port));
      await vi.waitFor(async () => {
        expect(await (await fetch(prefix + '/healthz')).json()).toMatchObject({ schemaVersion: expect.any(Number) });
      }, { timeout: 10_000 });
      expect((await fetch(prefix + '/v1/settings')).status).toBe(401);
      const authenticated = () => fetch(prefix + '/v1/settings', { headers: { authorization: `Bearer ${token}` } });
      const settings = await authenticated();
      expect(settings.status).toBe(200);
      const runtime = await settings.json();
      expect(runtime).toMatchObject({ routingV3: true, settings: { defaultExecutor: 'pi' }, executors: [{ id: 'pi', ok: true }] });
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const response = await fetch(prefix + '/v1/messages', { method: 'POST', headers,
        body: JSON.stringify({ mode: 'task', text: 'Return the local test reply.' }) });
      expect(response.status).toBe(201);
      const { task } = await response.json() as { task: { id: string } };
      await vi.waitFor(async () => {
        const detail = await fetch(prefix + '/v1/tasks/' + encodeURIComponent(task.id), { headers });
        expect(await detail.json(), owner.readStderr()).toMatchObject({
          task: { status: 'completed', executorId: 'pi' },
          runs: [{ status: 'succeeded', summary: expect.stringContaining(answer) }],
        });
      }, { timeout: 12_000 });
      expect(modelRequests).toBe(1);
      const socketPath = loadConfig(env).bridgeSocketPath;
      const actualStatus = await new Promise<number | undefined>((resolve, reject) => {
        const request = get({ socketPath, path: '/bridge/poll-steer', timeout: 2000 }, (response) => {
          response.resume();
          resolve(response.statusCode);
        });
        request.on('error', reject).on('timeout', () => request.destroy(new Error('Bridge response timed out.')));
      });
      expect(actualStatus).toBe(401);
      const controlKey = desktopControl.capability!;
      await expect(sendEmergencyControl(socketPath, 'wrong-capability', 'status')).rejects.toThrow();
      await expect(sendEmergencyControl(socketPath, controlKey, 'status')).resolves.toMatchObject({ phase: 'running' });
      await sendEmergencyControl(socketPath, controlKey, 'stop');
      await vi.waitFor(async () => {
        expect(await sendEmergencyControl(socketPath, controlKey, 'status')).toMatchObject({ phase: 'stopped' });
      });
      await expect(sendEmergencyControl(socketPath, controlKey, 'resume')).resolves.toMatchObject({ phase: 'running' });
      const contender = start('0');
      expect((await Promise.race([contender.done, owner.done]))[0]).toBe(1);
      expect(contender.readStderr()).toContain('EADDRINUSE');
      expect((await authenticated()).status).toBe(200);
    } finally {
      await Promise.allSettled(children.map((child) => child.stop()));
      model.closeAllConnections();
      if (model.listening) await new Promise<void>((done) => model.close(() => done()));
      rmSync(home, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 35_000);
