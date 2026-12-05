import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sendEmergencyControl } from '../desktop/src/browser-setup.js';
import { getBridgeAddress } from '../server/src/bridge/transport.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const root = process.cwd();
const upgradeScript = join(root, 'scripts', 'pegas-upgrade.mjs');
const desktopKey = 'upgrade-rehearsal-desktop';
const token = 'upgrade-test-bearer';
const exec = promisify(execFile);
const teardown: Array<() => Promise<void> | void> = [];

function temporaryDirectory() {
  // A short name leaves room for run-bridge.sock on macOS.
  const dir = mkdtempSync(join(tmpdir(), 'p-up-'));
  teardown.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(server: Server) {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return (server.address() as { port: number }).port;
}

function close(server: Server) {
  server.closeAllConnections();
  return new Promise<void>((done) => server.close(() => done()));
}

async function fixture(pinnedPi?: string, home = temporaryDirectory()) {
  const runtime = join(home, 'runtime');
  const database = join(home, 'pegas.sqlite');
  const current = join(runtime, 'current');
  const previous = join(runtime, 'previous');
  const lock = join(runtime, '.upgrade.lock');
  const stage = join(runtime, '.staged-release');
  const older = join(runtime, 'older-release');
  mkdirSync(older, { recursive: true });
  symlinkSync(root, current);
  symlinkSync(older, previous);
  const portLease = createServer();
  const port = await listen(portLease);
  await close(portLease);
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env, CI: 'true', PEGAS_HOME: home, PEGAS_PORT: String(port), PEGAS_HOST: '127.0.0.1',
    PEGAS_API_TOKEN: token, PEGAS_BASE_URL: base, PEGAS_TELEGRAM_BOT_TOKEN: '', PEGAS_TELEGRAM_ALLOWED_USER_ID: '',
    PEGAS_RELEASE_SHA: 'fixture', PEGAS_HEALTHZ_ATTEMPTS: '8', PEGAS_HEALTHZ_INTERVAL_MS: '35',
    PEGAS_UPGRADE_REQUEST_TIMEOUT_MS: '1000',
  };
  if (pinnedPi) {
    env.PEGAS_V3_PI_RPC = '1';
    env.PEGAS_V3_PI_BIN = pinnedPi;
    env.PEGAS_DESKTOP_BROWSER_SETUP = desktopKey;
  }
  delete env.PEGAS_EXPECTED_VERSION;
  const request = (path: string, method = 'GET', body?: unknown) => fetch(base + path, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(1500), body: body ? JSON.stringify(body) : undefined,
  });
  const queryDb = (path = database) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return db.prepare('SELECT text FROM upgrade_fixture').get()?.text; } finally { db.close(); }
  };
  function persist(text: string) {
    const db = new DatabaseSync(database);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS upgrade_fixture (text TEXT NOT NULL)');
      db.prepare('DELETE FROM upgrade_fixture').run();
      db.prepare('INSERT INTO upgrade_fixture VALUES (?)').run(text);
    } finally { db.close(); }
  }
  let service: ChildProcess | null = null;
  let output = '';
  async function stop() {
    if (!service || service.exitCode !== null || service.signalCode !== null) return;
    const exited = once(service, 'exit');
    service.kill('SIGTERM');
    await exited;
  }
  teardown.push(stop);
  async function start(target: string, overrides: NodeJS.ProcessEnv = {}) {
    output = '';
    service = spawn(process.execPath, [join(target, 'server', 'dist', 'index.js')], { env: { ...env, ...overrides }, cwd: target, stdio: ['ignore', 'pipe', 'pipe'] });
    service.stdout?.on('data', (chunk) => { output += chunk; });
    service.stderr?.on('data', (chunk) => { output += chunk; });
    await vi.waitFor(async () => {
      expect(service?.exitCode, output).toBeNull();
      expect((await request('/healthz')).status).toBe(200);
    }, { timeout: 4000 });
  }

  type LifecycleMode = 'normal' | 'no-launch' | 'wrong-release' | 'wrong-executor' | 'exit-before-listen' | 'stop-fails' | 'pretend-stop' | 'rollback-stop-fails';
  let mode: LifecycleMode = 'normal';
  let candidateAttempted = false;
  const lifecycle = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as { target: string };
      if (req.url === '/stop') {
        if (mode === 'stop-fails' || (mode === 'rollback-stop-fails' && candidateAttempted)) throw new Error('fixture stop failed');
        if (mode === 'pretend-stop') { res.end('ok'); return; }
        if (!candidateAttempted) persist('last old write before stop');
        await stop();
      } else if (req.url === '/start') {
        if (payload.target !== root) {
          candidateAttempted = true;
          if (mode === 'no-launch') {
            persist('unverified release write');
            res.end('ok');
            return;
          }
          if (mode === 'wrong-release') {
            await start(root);
            res.end('ok');
            return;
          }
          if (mode === 'exit-before-listen') {
            writeFileSync(join(payload.target, 'server', 'dist', 'storage', 'migrations', '099_upgrade_fixture.sql'),
              "UPDATE upgrade_fixture SET text = 'candidate migration before listen';");
            await start(payload.target, { PEGAS_PORT: '-1' });
          }
        }
        if (mode === 'wrong-executor' && payload.target !== root) {
          const api = join(payload.target, 'server', 'dist', 'api', 'server.js');
          const source = readFileSync(api, 'utf8');
          const statusMode = 'routingV3: Boolean(deps.config.piRpcBinary), activeBackground:';
          if (!source.includes(statusMode)) throw new Error('Candidate routing mode fixture is out of date.');
          writeFileSync(api, source.replace(statusMode, 'routingV3: false, activeBackground:'));
        }
        await start(payload.target);
        if (payload.target !== root) persist('staged candidate write');
      }
      res.end('ok');
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });
  const controllerPort = await listen(lifecycle);
  teardown.push(() => close(lifecycle));
  const client = join(home, 'lifecycle.mjs');
  writeFileSync(client, `
    const result = await fetch('http://127.0.0.1:${controllerPort}/' + process.argv[2], {
      method: 'POST', body: JSON.stringify({ target: process.env.PEGAS_RELEASE_DIR }),
    });
    if (!result.ok) throw new Error(await result.text());
  `);
  const hook = (action: string) => [process.execPath, client, action].map((part) => JSON.stringify(part)).join(' ');
  const upgrade = (overrides: NodeJS.ProcessEnv = {}, args: string[] = []) => exec(process.execPath, [
    upgradeScript, '--skip-build', '--stop-cmd', hook('stop'), '--restart-cmd', hook('start'), ...args,
  ], { cwd: root, env: { ...env, ...overrides }, timeout: 24_000 });

  await start(root);
  persist('initial old state');
  const restartCurrent = async () => { await stop(); await start(readlinkSync(current)); };
  return { upgrade, request, queryDb, home, current, previous, older, lock, stage, restartCurrent, stopCurrent: stop,
    setMode: (next: LifecycleMode) => { mode = next; } };
}

beforeAll(async () => {
  await exec('pnpm', ['--filter', '@pegas/contracts', 'build'], { cwd: root });
  await exec('pnpm', ['--filter', '@pegas/server', 'build'], { cwd: root });
}, 25_000);

afterEach(async () => {
  while (teardown.length) await teardown.pop()?.();
});

describe('verified process upgrade and SQLite rollback', () => {
  it('builds an isolated release and promotes the new process of the same version', async () => {
    const parent = temporaryDirectory();
    const home = process.platform === 'win32' ? parent : join(parent, '长'.repeat(40));
    mkdirSync(home, { recursive: true });
    if (process.platform !== 'win32') {
      const alias = dirname(getBridgeAddress(home));
      teardown.push(() => rmSync(alias, { force: true }));
    }
    const f = await fixture(undefined, home);
    const original = await (await f.request('/internal/upgrade-status')).json();
    await expect(f.upgrade()).resolves.toMatchObject({ stdout: expect.stringContaining('promoted') });
    const running = await (await f.request('/internal/upgrade-status')).json();
    const target = readlinkSync(f.current);
    const id = (JSON.parse(readFileSync(join(target, 'pegas-release.json'), 'utf8')) as { id: string }).id;
    expect(running).toMatchObject({ releaseId: id, draining: false });
    expect(running.instanceId).not.toBe(original.instanceId);
    expect(readlinkSync(f.previous)).toBe(root);
    expect(existsSync(f.stage)).toBe(false);
    expect(existsSync(f.lock)).toBe(false);
    const backup = readdirSync(join(f.home, 'backups')).find((name) => name.endsWith('.sqlite'))!;
    expect(f.queryDb(join(f.home, 'backups', backup))).toBe('last old write before stop');
  }, 30_000);

  it('restores database and pointers after the staged candidate fails verification', async () => {
    const f = await fixture();
    await expect(f.upgrade({ PEGAS_EXPECTED_VERSION: 'incompatible' })).rejects.toMatchObject({
      stderr: expect.stringContaining('Previous release pointer restored'),
    });
    expect(readlinkSync(f.current)).toBe(root);
    expect(readlinkSync(f.previous)).toBe(f.older);
    expect(f.queryDb()).toBe('last old write before stop');
    expect(await (await f.request('/healthz')).json()).toMatchObject({ draining: false, releaseId: null });
    const failed = readdirSync(join(f.home, 'backups')).find((name) => name.startsWith('failed-'))!;
    expect(f.queryDb(join(f.home, 'backups', failed, 'pegas.sqlite'))).toBe('staged candidate write');
    expect(existsSync(f.lock)).toBe(false);
  }, 30_000);

  it('restores the database even when the staged candidate fails before opening HTTP', async () => {
    const f = await fixture();
    f.setMode('exit-before-listen');
    await expect(f.upgrade()).rejects.toMatchObject({ stderr: expect.stringContaining('Previous release pointer restored') });
    expect(readlinkSync(f.current)).toBe(root);
    expect(f.queryDb()).toBe('last old write before stop');
    const failed = readdirSync(join(f.home, 'backups')).find((name) => name.startsWith('failed-'))!;
    expect(f.queryDb(join(f.home, 'backups', failed, 'pegas.sqlite'))).toBe('candidate migration before listen');
  }, 30_000);

  it('persists staged activation before acknowledging it and survives a supervisor restart', async () => {
    const f = await fixture();
    await f.upgrade();
    const running = await (await f.request('/internal/upgrade-status')).json();
    const runId = 'run-inbox-staged-fixture';
    const database = join(f.home, 'pegas.sqlite');
    const tx = new TransactionManager(database);
    try {
      const tasks = new TaskRepository(tx, new PrivacyMasker());
      const now = new Date().toISOString();
      const task = {
        id: 'task-staged-fixture', projectId: null, title: 'Queued inbox message', intent: 'Complete after activation',
        clarifiedGoal: '', workspaceMode: { kind: 'none' as const }, workerProfile: 'general',
        executorId: 'mock', status: 'queued' as const, mergedAt: null, reopenedCount: 0,
        upstreamTaskIds: [], activeRunId: runId, createdAt: now, updatedAt: now,
      };
      tasks.insertTask(task);
      tasks.writeAheadQueuedRun(task, runId);
    } finally {
      tx.close();
    }
    const readRunStatus = () => {
      const db = new DatabaseSync(database, { readOnly: true });
      try { return db.prepare('SELECT status FROM runs WHERE id = ?').get(runId)?.status; } finally { db.close(); }
    };
    writeFileSync(f.stage, JSON.stringify({ id: running.releaseId }));
    await f.restartCurrent();
    const staged = await (await f.request('/internal/upgrade-status')).json();
    expect(staged.draining).toBe(true);
    expect(readRunStatus()).toBe('queued');
    const stagedClaim = readFileSync(f.stage, 'utf8');
    writeFileSync(f.stage, JSON.stringify({ id: running.releaseId, pid: 1 }));
    const rejected = await f.request('/internal/resume', 'POST', { instanceId: staged.instanceId });
    expect(rejected.status).toBe(409);
    expect((await (await f.request('/healthz')).json()).draining).toBe(true);
    expect((await f.request('/v1/messages', 'POST', { text: 'Still staged' })).status).toBe(503);
    expect(readRunStatus()).toBe('queued');
    writeFileSync(f.stage, stagedClaim);
    const resumed = await f.request('/internal/resume', 'POST', { instanceId: staged.instanceId });
    expect(await resumed.json()).toMatchObject({ draining: false, releaseId: running.releaseId });
    expect(existsSync(f.stage)).toBe(false);
    await vi.waitFor(() => expect(readRunStatus()).toBe('failed'));
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      expect(db.prepare('SELECT error_message FROM runs WHERE id = ?').get(runId)?.error_message)
        .toContain('Executor adapter not registered: mock');
    } finally {
      db.close();
    }
    await f.restartCurrent();
    expect(await (await f.request('/internal/upgrade-status')).json())
      .toMatchObject({ draining: false, releaseId: running.releaseId });
  }, 30_000);

  it.skipIf(!process.env.PEGAS_TEST_REAL_PI)('holds staged V3 emergency writes until its own activation', async () => {
    const f = await fixture(process.env.PEGAS_TEST_REAL_PI!);
    await f.upgrade();
    const running = await (await f.request('/internal/upgrade-status')).json();
    writeFileSync(f.stage, JSON.stringify({ id: running.releaseId }));
    await f.restartCurrent();
    const staged = await (await f.request('/internal/upgrade-status')).json();
    expect(staged).toMatchObject({ draining: true });
    expect((await f.request('/v1/ops/emergency-stop', 'POST')).status).toBe(503);
    await expect(sendEmergencyControl(getBridgeAddress(f.home), desktopKey, 'stop')).rejects.toThrow(/尚未接管/);
    const status = await (await f.request('/v1/ops/emergency-stop')).json();
    expect(status.phase).toBe('running');
    expect((await f.request('/internal/resume', 'POST', { instanceId: staged.instanceId })).status).toBe(200);
    expect((await f.request('/internal/drain', 'POST')).status).toBe(200);
    const stopped = await f.request('/v1/ops/emergency-stop', 'POST');
    expect(stopped.status).toBe(202);
    await vi.waitFor(async () => {
      expect(await (await f.request('/v1/ops/emergency-stop')).json()).toMatchObject({ phase: 'stopped' });
    });
  }, 30_000);

  it.skipIf(!process.env.PEGAS_TEST_REAL_PI)('rolls back if a staged candidate advertises a different routing runtime', async () => {
    const f = await fixture(process.env.PEGAS_TEST_REAL_PI!);
    f.setMode('wrong-executor');
    await expect(f.upgrade()).rejects.toMatchObject({ stderr: expect.stringContaining('Candidate did not report the required V3 runtime') });
    expect(readlinkSync(f.current)).toBe(root);
    expect(await (await f.request('/internal/upgrade-status')).json())
      .toMatchObject({ releaseId: null, routingV3: true, draining: false });
    expect(f.queryDb()).toBe('last old write before stop');
  }, 30_000);

  it.skipIf(!process.env.PEGAS_TEST_REAL_PI)('rejects an old-mode candidate when no service is currently running', async () => {
    const f = await fixture(process.env.PEGAS_TEST_REAL_PI!);
    await f.stopCurrent();
    f.setMode('wrong-executor');
    await expect(f.upgrade()).rejects.toMatchObject({
      stderr: expect.stringContaining('Candidate did not report the required V3 runtime'),
    });
    expect(readlinkSync(f.current)).toBe(root);
    expect(f.queryDb()).toBe('initial old state');
    expect(existsSync(f.stage)).toBe(false);
  }, 30_000);

  it.skipIf(!process.env.PEGAS_TEST_REAL_PI)('leaves the old service running when compatibility mode cannot be established', async () => {
    const f = await fixture(process.env.PEGAS_TEST_REAL_PI!);
    const paths: string[] = [];
    const compatibilityPeer = createServer(async (req, res) => {
      const path = req.url ?? '/';
      paths.push(path);
      if (path === '/v1/settings' || path === '/internal/drain') {
        res.writeHead(503).end();
        return;
      }
      const response = await f.request(path);
      const { routingV3: _unknownLegacyStatus, ...body } = await response.json();
      res.writeHead(response.status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    try {
      const port = await listen(compatibilityPeer);
      await expect(f.upgrade({ PEGAS_BASE_URL: `http://127.0.0.1:${port}` })).rejects.toMatchObject({
        stderr: expect.stringContaining('Could not confirm the active service routing mode'),
      });
      expect(paths).not.toContain('/internal/drain');
      expect(readlinkSync(f.current)).toBe(root);
      expect(await (await f.request('/internal/upgrade-status')).json()).toMatchObject({ draining: false, routingV3: true });
    } finally {
      if (compatibilityPeer.listening) await close(compatibilityPeer);
    }
  }, 30_000);

  it('refuses to promote when the start hook returns success without starting the candidate', async () => {
    const f = await fixture();
    f.setMode('no-launch');
    await expect(f.upgrade()).rejects.toMatchObject({ stderr: expect.stringContaining('Previous release pointer restored') });
    expect(readlinkSync(f.current)).toBe(root);
    expect(f.queryDb()).toBe('unverified release write');
    expect(await (await f.request('/healthz')).json()).toMatchObject({ draining: false, releaseId: null });
  }, 30_000);

  it('refuses to open a staged data directory from the wrong release', async () => {
    const f = await fixture();
    f.setMode('wrong-release');
    await expect(f.upgrade()).rejects.toMatchObject({ stderr: expect.stringContaining('Previous release pointer restored') });
    expect(readlinkSync(f.current)).toBe(root);
    expect(f.queryDb()).toBe('last old write before stop');
    expect(await (await f.request('/internal/upgrade-status')).json()).toMatchObject({ releaseId: null, draining: false });
  }, 30_000);

  it('resumes the old process if its stop hook fails', async () => {
    const f = await fixture();
    const original = await (await f.request('/internal/upgrade-status')).json();
    f.setMode('stop-fails');
    await expect(f.upgrade()).rejects.toMatchObject({ stderr: expect.stringContaining('stopped before promotion') });
    expect(await (await f.request('/internal/upgrade-status')).json()).toMatchObject({ instanceId: original.instanceId, draining: false });
    expect(f.queryDb()).toBe('initial old state');
    expect(readlinkSync(f.current)).toBe(root);
  }, 30_000);

  it('does not back up or switch when the stop hook leaves the old process running', async () => {
    const f = await fixture();
    const original = await (await f.request('/internal/upgrade-status')).json();
    f.setMode('pretend-stop');
    await expect(f.upgrade()).rejects.toMatchObject({ stderr: expect.stringContaining('stopped before promotion') });
    expect(await (await f.request('/internal/upgrade-status')).json())
      .toMatchObject({ instanceId: original.instanceId, draining: false });
    expect(readlinkSync(f.current)).toBe(root);
    expect(f.queryDb()).toBe('initial old state');
    expect(readdirSync(join(f.home, 'backups'))).toEqual([]);
  }, 30_000);

  it('keeps the running candidate data and lock if its rollback stop fails', async () => {
    const f = await fixture();
    f.setMode('rollback-stop-fails');
    await expect(f.upgrade({ PEGAS_EXPECTED_VERSION: 'incompatible' })).rejects.toMatchObject({
      stderr: expect.stringContaining('Automatic recovery halted'),
    });
    expect(await (await f.request('/healthz')).json()).toMatchObject({ draining: true, releaseId: expect.any(String) });
    expect((await f.request('/v1/messages', 'POST', { text: 'Should remain staged', mode: 'chat' })).status).toBe(503);
    expect(readlinkSync(f.current)).not.toBe(root);
    expect(readlinkSync(f.previous)).toBe(f.older);
    expect(f.queryDb()).toBe('staged candidate write');
    expect(existsSync(f.lock)).toBe(true);
    expect(existsSync(f.stage)).toBe(true);
  }, 30_000);

  it('leaves an existing upgrade lock under its original owner', async () => {
    const f = await fixture();
    const owner = JSON.stringify({ pid: 1, id: 'existing' });
    writeFileSync(f.lock, owner);
    await expect(f.upgrade()).rejects.toMatchObject({ stderr: expect.stringContaining('Upgrade lock already exists') });
    expect(readFileSync(f.lock, 'utf8')).toBe(owner);
    expect(readlinkSync(f.current)).toBe(root);
  });
});
