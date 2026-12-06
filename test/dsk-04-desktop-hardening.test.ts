import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { configureLocalPiEnvironment, requirePackagedPi } from '../desktop/src/packaged-pi-runtime.js';
import { sendEmergencyControl } from '../desktop/src/browser-setup.js';
import { startRendererServer } from '../desktop/src/renderer-server.js';
import { isAllowedNavigationUrl, loadRendererPort, resolveDesktopEndpoint, saveRendererPort, waitForLocalBackend } from '../desktop/src/shell-helpers.js';
import noExplicitAnyRule from '../scripts/checks/ratchets/no-explicit-any.mjs';
import noTsSuppressRule from '../scripts/checks/ratchets/no-ts-suppress.mjs';

const REPO_ROOT = process.cwd();
const UPGRADE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'pegas-upgrade.mjs');

const tempDirs: string[] = [];
const servers: Server[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeRepo(version = '2.7.3'): string {
  const dir = createTempDir('pegas-upgrade-repo-');
  mkdirSync(path.join(dir, 'packages'), { recursive: true });
  mkdirSync(path.join(dir, 'server'), { recursive: true });
  mkdirSync(path.join(dir, 'web'), { recursive: true });
  mkdirSync(path.join(dir, 'desktop'), { recursive: true });
  writeFileSync(path.join(dir, 'desktop', 'package.json'), JSON.stringify({ name: '@pegas/desktop', version }, null, 2));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pegas-v2', version }, null, 2));
  writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n  - 'server'\n  - 'web'\n  - 'desktop'\n");
  writeFileSync(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  return dir;
}

async function startMockServer(
  handler: (url: string, method: string, auth: string | undefined) => { status: number; body: Record<string, unknown> },
): Promise<{ baseUrl: string; server: Server }> {
  const server = createServer((req, res) => {
    const result = handler(req.url ?? '/', req.method ?? 'GET', req.headers.authorization);
    res.writeHead(result.status, {
      'content-type': 'application/json',
      connection: 'close',
    });
    res.end(JSON.stringify(result.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock HTTP server');
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server };
}

function runUpgrade(opts: {
  cwd: string;
  home: string;
  baseUrl: string;
  token?: string;
  args?: string[];
  extraEnv?: Record<string, string>;
}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PEGAS_HOME: opts.home,
    PEGAS_BASE_URL: opts.baseUrl,
    PEGAS_SKIP_BUILD: '1',
    PEGAS_RELEASE_SHA: 'abc1234',
    PEGAS_HEALTHZ_ATTEMPTS: '2',
    PEGAS_HEALTHZ_INTERVAL_MS: '20',
    ...opts.extraEnv,
  };
  if (opts.token !== undefined) {
    env.PEGAS_API_TOKEN = opts.token;
  } else {
    delete env.PEGAS_API_TOKEN;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [UPGRADE_SCRIPT, ...(opts.args ?? [])], {
      cwd: opts.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf-8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

function symlinkExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('P0-6 & P0-20 Electron desktop security hardening & ratchets coverage', () => {
  it('trusts only the exact HTTP renderer origin and uses loopback for the local API', () => {
    const trustedOrigins = new Set(['http://127.0.0.1:4900']);
    expect(isAllowedNavigationUrl('http://127.0.0.1:4900/chat', trustedOrigins)).toBe(true);
    expect(isAllowedNavigationUrl('http://127.0.0.1:4310/settings', trustedOrigins)).toBe(false);
    expect(isAllowedNavigationUrl('file:///web/dist/index.html', trustedOrigins)).toBe(false);
    expect(isAllowedNavigationUrl('https://example.invalid', trustedOrigins)).toBe(false);
    expect(isAllowedNavigationUrl(undefined, trustedOrigins)).toBe(false);
    expect(resolveDesktopEndpoint({ PEGAS_HOST: '192.0.2.12', PEGAS_PORT: '5010' }).apiBaseUrl).toBe('http://127.0.0.1:5010');
  });

  it('requires an installed Pi with the exact version and a supported desktop Node', () => {
    const resources = createTempDir('pegas-desktop-pi-');
    expect(() => requirePackagedPi(resources, '22.16.0')).toThrow('Node 24.9');
    expect(() => requirePackagedPi(resources, '24.8.0')).toThrow('Node 24.9');
    expect(() => requirePackagedPi(resources)).toThrow('缺少 Pi');

    const cli = path.join(resources, 'runtime', 'pi', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, "console.log('1.6.9');");
    expect(() => requirePackagedPi(resources)).toThrow('应为 1.7.0');
    writeFileSync(cli, "throw new Error('broken runtime');");
    expect(() => requirePackagedPi(resources)).toThrow('无法启动');
    writeFileSync(cli, "console.log(process.argv[2] === '--version' && process.env.ELECTRON_RUN_AS_NODE === '1' ? '1.7.0' : 'wrong launch');");
    expect(requirePackagedPi(resources)).toBe(realpathSync(cli));
    writeFileSync(cli, "console.log('1.8.0');");
    expect(requirePackagedPi(resources)).toBe(realpathSync(cli));
    writeFileSync(cli, "console.log('2.0.0');");
    expect(() => requirePackagedPi(resources)).toThrow('应为 1.7.0');
    const desktopPkg = JSON.parse(readFileSync(path.join(process.cwd(), 'desktop', 'package.json'), 'utf-8'));
    expect(desktopPkg.scripts['build:resources']).toContain('stage-pi-runtime.mjs');

    const outside = path.join(createTempDir('pegas-pi-outside-'), 'cli.cjs');
    writeFileSync(outside, "console.log('1.7.0');");
    rmSync(cli);
    symlinkSync(outside, cli);
    expect(() => requirePackagedPi(resources)).toThrow('超出安装资源目录');
  });

  it.each(['win32', 'darwin'] as const)('requires the bundled Pi for a packaged V3 backend on %s', (platform) => {
    const resourcesPath = createTempDir('pegas-desktop pi-');
    const env: NodeJS.ProcessEnv = {
      PEGAS_V3_PI_RPC: '0', PEGAS_V3_PI_BIN: 'global-pi', PEGAS_V3_PI_ENTRY: 'inherited-cli.js',
      NODE_PATH: 'inherited-modules', NODE_OPTIONS: 'inherited-options',
    };
    expect(() => configureLocalPiEnvironment(env, { packaged: true, platform })).toThrow('找不到应用安装资源');
    const options = { packaged: true, platform, resourcesPath };
    expect(() => configureLocalPiEnvironment(env, options)).toThrow('缺少 Pi');

    const cli = path.join(resourcesPath, 'runtime', 'pi', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, "console.log('1.6.9');");
    expect(() => configureLocalPiEnvironment(env, options)).toThrow('应为 1.7.0');
    writeFileSync(cli, "console.log(process.argv[2] === '--version' && process.env.ELECTRON_RUN_AS_NODE === '1' ? '1.7.0' : 'wrong launch');");

    configureLocalPiEnvironment(env, options);
    expect(env).toEqual({ PEGAS_V3_PI_ENTRY: realpathSync(cli) });
  });

  it('removes obsolete mode and conflicting Windows options regardless of variable case', () => {
    const resourcesPath = createTempDir('pegas-win-pi-');
    const env: NodeJS.ProcessEnv = { pegas_v3_pi_rpc: '0', pegas_v3_pi_entry: 'untrusted.js',
      Pegas_V3_Pi_Bin: 'global-pi', Node_Options: 'inherited-options', node_path: 'inherited-modules', TEMP: resourcesPath };
    const options = { packaged: true, platform: 'win32' as const, resourcesPath };
    expect(() => configureLocalPiEnvironment(env, options)).toThrow('缺少 Pi');

    const cli = path.join(resourcesPath, 'runtime', 'pi', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, "console.log('1.7.0');");
    configureLocalPiEnvironment(env, options);

    expect(env).toEqual({ PEGAS_V3_PI_ENTRY: realpathSync(cli), TEMP: resourcesPath });
  });

  it.each([
    { name: 'an unpackaged V3 build', platform: 'win32', packaged: false, rpc: '1' },
    { name: 'an unsupported package platform', platform: 'linux', packaged: true, rpc: '1' },
  ] as const)('keeps the existing environment defaults for $name', ({ platform, packaged, rpc }) => {
    const env: NodeJS.ProcessEnv = { PEGAS_V3_PI_RPC: rpc, PEGAS_V3_PI_ENTRY: 'inherited-cli.js',
      PEGAS_V3_PI_BIN: 'global-pi', NODE_PATH: 'inherited-modules', NODE_OPTIONS: 'inherited-options' };

    configureLocalPiEnvironment(env, { platform, packaged });

    expect(env).toEqual({ PEGAS_V3_PI_BIN: 'global-pi',
      NODE_PATH: 'inherited-modules', NODE_OPTIONS: 'inherited-options' });
  });

  it('serves the packaged app and assets on a loopback origin and isolates neighboring files', async () => {
    const root = createTempDir('pegas-desktop-web-');
    const web = path.join(root, 'web');
    mkdirSync(path.join(web, 'assets'), { recursive: true });
    writeFileSync(path.join(web, 'index.html'), '<main>Pegas</main>');
    writeFileSync(path.join(web, 'assets', 'entry.js'), 'export {};');
    writeFileSync(path.join(root, 'sibling.txt'), 'outside');
    symlinkSync(path.join(root, 'sibling.txt'), path.join(web, 'assets', 'sibling.txt'));
    const { server, url } = await startRendererServer(web);
    servers.push(server);
    expect(new URL(url).hostname).toBe('127.0.0.1');
    expect(await (await fetch(url)).text()).toBe('<main>Pegas</main>');
    const js = await fetch(`${url}assets/entry.js`);
    expect(js.headers.get('content-type')).toMatch(/javascript/);
    expect(await js.text()).toBe('export {};');
    expect((await fetch(`${url}assets/sibling.txt`)).status).toBe(404);
    expect((await fetch(`${url}v1/settings`)).status).toBe(404);
    expect((await fetch(url, { method: 'POST' })).status).toBe(405);
  });

  it('reuses the saved renderer origin after restart and handles a port collision', async () => {
    const root = createTempDir('pegas-renderer-port-');
    writeFileSync(path.join(root, 'index.html'), '<main>Pegas</main>');
    const first = await startRendererServer(root, loadRendererPort(root));
    saveRendererPort(root, Number(new URL(first.url).port));
    servers.push(first.server);
    const fallback = await startRendererServer(root, loadRendererPort(root));
    servers.push(fallback.server);
    expect(fallback.url).not.toBe(first.url);
    await new Promise<void>((done) => first.server.close(() => done()));
    const restored = await startRendererServer(root, loadRendererPort(root));
    servers.push(restored.server);
    expect(restored.url).toBe(first.url);
  });

  it('starts the bundled server outside the workspace and accepts REST and SSE from a loopback renderer', async () => {
    const root = createTempDir('pkg-');
    const resources = path.join(root, 'server');
    const migrations = path.join(resources, 'migrations');
    mkdirSync(migrations, { recursive: true });
    writeFileSync(path.join(migrations, '999_retired.sql'), 'CREATE TABLE retired (id INTEGER);\n');
    writeFileSync(path.join(resources, 'neighbor.txt'), 'caller-owned');
    await promisify(execFile)(process.execPath, ['desktop/scripts/stage-server.mjs', resources]);
    const sourceMigrations = path.join(REPO_ROOT, 'server', 'src', 'storage', 'migrations');
    const migrationFiles = readdirSync(sourceMigrations).filter((file) => file.endsWith('.sql')).sort();
    expect(readdirSync(migrations).sort()).toEqual(migrationFiles);
    for (const file of migrationFiles) {
      expect(readFileSync(path.join(migrations, file))).toEqual(readFileSync(path.join(sourceMigrations, file)));
    }
    expect(readFileSync(path.join(resources, 'neighbor.txt'), 'utf8')).toBe('caller-owned');
    const schemaVersion = Math.max(...migrationFiles.map((file) => Number(file.split('_')[0])));
    const web = path.join(root, 'web');
    mkdirSync(web);
    writeFileSync(path.join(web, 'index.html'), '<main>Pegas</main>');
    const renderer = await startRendererServer(web);
    servers.push(renderer.server);
    const lease = createServer().listen(0, '127.0.0.1');
    await once(lease, 'listening');
    const port = (lease.address() as { port: number }).port;
    await new Promise<void>((done) => lease.close(() => done()));

    const fixtureToken = 'desktop-integration';
    const base = `http://127.0.0.1:${port}`;
    const desktopCapability = 'desktop-integration-control';
    const unix = process.platform !== 'win32';
    const pi = path.join(root, 'pi');
    if (unix) writeFileSync(pi, `#!/bin/sh\n[ "$1" = --version ] || exit 1\nprintf '1.7.0\\n'\n`, { mode: 0o700 });
    const launch = (home: string, apiPort: number) => spawn(process.execPath, [path.join(resources, 'index.mjs')], {
      cwd: root,
      env: { ...process.env, PEGAS_HOME: path.join(root, home), PEGAS_HOST: '127.0.0.1', PEGAS_PORT: String(apiPort), PEGAS_API_TOKEN: fixtureToken,
        PEGAS_V3_PI_RPC: unix ? '1' : '0', PEGAS_V3_PI_BIN: pi, PEGAS_V3_PI_ENTRY: undefined,
        PEGAS_DESKTOP_BROWSER_SETUP: desktopCapability, PEGAS_TELEGRAM_BOT_TOKEN: '' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const homeName = unix ? '长'.repeat(40) : 'h';
    const child = launch(homeName, port);
    const exited = once(child, 'exit');
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });

    let bridgeAddress: string | undefined;
    try {
      bridgeAddress = await waitForLocalBackend(child, new AbortController().signal, 5000);
      expect(child.exitCode, stderr).toBeNull();
      if (unix) {
        const home = path.join(root, homeName);
        expect(lstatSync(path.join(home, 'run-bridge.sock')).isSocket()).toBe(true);
        expect(realpathSync(path.dirname(bridgeAddress))).toBe(realpathSync(home));
        expect(Buffer.byteLength(bridgeAddress)).toBeLessThanOrEqual(103);
        await expect(sendEmergencyControl(bridgeAddress, desktopCapability, 'status')).resolves.toMatchObject({ phase: 'running' });
        await expect(sendEmergencyControl(bridgeAddress, 'other-capability', 'status')).rejects.toThrow('local desktop capability');

        symlinkSync(home, path.join(root, 'short'));
        const contender = launch('short', 0);
        const closed = once(contender, 'close');
        let contenderError = '';
        contender.stderr.on('data', (chunk) => { contenderError += String(chunk); });
        try {
          await expect(waitForLocalBackend(contender, new AbortController().signal, 5000)).rejects.toThrow(/就绪/);
          expect(await closed).toEqual([1, null]);
          expect(contenderError).toContain('already owns Local Bridge socket');
        } finally {
          if (contender.exitCode === null && contender.signalCode === null) contender.kill('SIGTERM');
          await closed;
        }
      }
      const response = await fetch(`${base}/healthz`);
      expect(await response.json()).toMatchObject({ ok: true, schemaVersion });
      const origin = new URL(renderer.url).origin;
      const preflight = await fetch(`${base}/v1/settings`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,content-type' },
      });
      expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
      const headers = { origin, authorization: `Bearer ${fixtureToken}` };
      expect((await fetch(`${base}/v1/settings`, { headers })).status).toBe(200);
      const sse = await fetch(`${base}/v1/sse`, { headers });
      expect(sse.status).toBe(200);
      expect(sse.headers.get('access-control-allow-origin')).toBe(origin);
      expect(sse.headers.get('content-type')).toContain('text/event-stream');
      await sse.body?.cancel();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      expect(await exited, stderr).toEqual([0, null]);
      if (unix && bridgeAddress) unlinkSync(path.dirname(bridgeAddress));
    }

    const collision = launch('collision', Number(new URL(renderer.url).port));
    const collisionClosed = once(collision, 'close');
    let collisionError = '';
    collision.stderr.on('data', (chunk) => { collisionError += String(chunk); });
    try {
      await expect(waitForLocalBackend(collision, new AbortController().signal, 5000)).rejects.toThrow(/就绪/);
      expect(await collisionClosed).toEqual([1, null]);
      expect(collisionError).toContain('EADDRINUSE');
      expect(await (await fetch(renderer.url)).text()).toBe('<main>Pegas</main>');
    } finally {
      if (collision.exitCode === null && collision.signalCode === null) collision.kill('SIGTERM');
      await collisionClosed;
    }
  }, 15_000);

  it('keeps waiting after an unrelated IPC message and releases listeners when the owned child is ready', async () => {
    const address = path.resolve('bridge.sock');
    const child = spawn(process.execPath, ['-e', `
      process.send('diagnostic');
      process.once('message', () => process.send({ type: 'pegas:server-listening', bridgeAddress: process.argv[1] }));
    `, address], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = once(child, 'exit');
    const diagnostic = once(child, 'message', { signal: AbortSignal.timeout(1500) });
    let ready = false;
    const waiting = waitForLocalBackend(child, new AbortController().signal, 2500).then((value) => { ready = true; return value; });
    try {
      expect((await diagnostic)[0]).toBe('diagnostic');
      expect(ready).toBe(false);
      child.send('continue');
      expect(await waiting).toBe(address);
      expect(ready).toBe(true);
      expect(child.listenerCount('message')).toBe(0);
      expect(child.listenerCount('disconnect')).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    }
  });

  it.each([
    ['exit', 'process.exit(1)', /就绪/],
    ['disconnect', 'process.disconnect(); setInterval(() => {}, 1000)', /通道.*断开/],
    ['timeout', 'setInterval(() => {}, 1000)', /超时/],
    ['quit', 'setInterval(() => {}, 1000)', /取消/],
    ['bridge address', "process.send({ type: 'pegas:server-listening', bridgeAddress: './untrusted' }); setInterval(() => {}, 1000)", /控制地址无效/],
  ] as const)('rejects startup after %s and removes readiness listeners', async (kind, script, message) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = once(child, 'exit');
    const startup = new AbortController();
    const waiting = waitForLocalBackend(child, startup.signal, kind === 'timeout' ? 20 : 2500);
    if (kind === 'quit') startup.abort();
    try {
      await expect(waiting).rejects.toThrow(message);
      expect(child.listenerCount('message')).toBe(0);
      expect(child.listenerCount('disconnect')).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    }
  });

  it('enforces sandbox: true, will-navigate, CSP dedup, IPC senderFrame checks, permission handler, single-instance exit(0), and zero explicit any in desktop/src/main.ts', () => {
    const mainSrc = readFileSync(path.join(REPO_ROOT, 'desktop', 'src', 'main.ts'), 'utf-8');
    expect(mainSrc).toContain('sandbox: true');
    expect(mainSrc).toContain('preload.cjs');
    expect(mainSrc).toContain("on('will-navigate'");
    expect(mainSrc).toContain('Content-Security-Policy');
    expect(mainSrc).toContain("headerName.toLowerCase() === 'content-security-policy'");
    expect(mainSrc).toContain('event.senderFrame?.url');
    expect(mainSrc).toContain('setPermissionRequestHandler');
    expect(mainSrc).toContain('app.exit(0)');
    expect(mainSrc).toContain('app.isPackaged');
    expect(mainSrc).toContain('resourcesPath');

    const anyResult = noExplicitAnyRule.count(mainSrc);
    expect(anyResult.count, `Found explicit any on lines: ${anyResult.lines.join(', ')}`).toBe(0);
    const suppressResult = noTsSuppressRule.count(mainSrc);
    expect(suppressResult.count).toBe(0);
  });

  it('removes createRequire and process.env reads from desktop/src/preload.ts and uses controlled IPC', () => {
    const preloadSrc = readFileSync(path.join(REPO_ROOT, 'desktop', 'src', 'preload.ts'), 'utf-8');
    expect(preloadSrc).not.toContain('createRequire');
    expect(preloadSrc).not.toContain('process.env');
    expect(preloadSrc).toContain("ipcRenderer.invoke('pegas:get-config')");
    expect(preloadSrc).toContain('removeListener');
    expect(noExplicitAnyRule.count(preloadSrc).count).toBe(0);

    const desktopPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'desktop', 'package.json'), 'utf-8')) as {
      build?: { extraResources?: Array<{ from?: string; to?: string }> };
    };
    const extraResources = desktopPkg.build?.extraResources ?? [];
    expect(extraResources).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: '../web/dist', to: 'web/dist' }),
      expect.objectContaining({ from: 'dist/server-runtime', to: 'server/dist' }),
    ]));
  });
});
