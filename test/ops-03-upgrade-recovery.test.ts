import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isAllowedNavigationUrl } from '../desktop/src/shell-helpers.js';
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

describe('P0-7 pegas-upgrade.mjs upgrade & rollback closure', () => {
  it('refuses upgrade when PEGAS_API_TOKEN is missing unless --skip-drain is passed, and copies desktop/', async () => {
    const repoDir = createFakeRepo('2.7.3');
    const homeDir = createTempDir('pegas-upgrade-home-');
    const { baseUrl } = await startMockServer((url) => {
      if (url === '/healthz') return { status: 200, body: { ok: true, version: '2.7.3' } };
      return { status: 404, body: {} };
    });

    const refused = await runUpgrade({ cwd: repoDir, home: homeDir, baseUrl });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('PEGAS_API_TOKEN');
    expect(refused.stderr).toContain('--skip-drain');
    expect(existsSync(path.join(homeDir, 'runtime', '.upgrade.lock'))).toBe(false);

    const allowed = await runUpgrade({
      cwd: repoDir,
      home: homeDir,
      baseUrl,
      args: ['--skip-drain'],
    });
    expect(allowed.status, allowed.stderr).toBe(0);
    const currentTarget = readlinkSync(path.join(homeDir, 'runtime', 'current'));
    expect(existsSync(path.join(currentTarget, 'pnpm-lock.yaml'))).toBe(true);
    expect(existsSync(path.join(currentTarget, 'desktop', 'package.json'))).toBe(true);
  });

  it('reclaims stale dead-PID lock automatically and refuses active live-PID lock without deleting it', async () => {
    const repoDir = createFakeRepo('2.7.3');
    const homeDir = createTempDir('pegas-upgrade-lock-');
    const runtimeDir = path.join(homeDir, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const lockPath = path.join(runtimeDir, '.upgrade.lock');

    let drainCalls = 0;
    const { baseUrl } = await startMockServer((url, method, auth) => {
      if (url === '/internal/drain' && method === 'POST' && auth === 'Bearer test-token') {
        drainCalls += 1;
        return { status: 200, body: { draining: true, activeRuns: 0 } };
      }
      if (url === '/healthz') return { status: 200, body: { ok: true, version: '2.7.3' } };
      return { status: 401, body: {} };
    });

    // 1. Live PID lock must block and remain intact
    const livePayload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
    writeFileSync(lockPath, livePayload, 'utf-8');
    const blocked = await runUpgrade({ cwd: repoDir, home: homeDir, baseUrl, token: 'test-token' });
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain(`pid=${process.pid}`);
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf-8')).toBe(livePayload);

    // 2. Stale dead-PID lock must be reclaimed and upgrade succeeds
    writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: '2026-01-01T00:00:00.000Z' }), 'utf-8');
    const markerFile = path.join(homeDir, 'restarted.txt');
    const restartSnippet = `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ok')`;
    const reclaimed = await runUpgrade({
      cwd: repoDir,
      home: homeDir,
      baseUrl,
      token: 'test-token',
      args: ['--restart-cmd', `node -e ${JSON.stringify(restartSnippet)}`],
    });
    expect(reclaimed.status, reclaimed.stderr).toBe(0);
    expect(reclaimed.stderr).toContain('reclaiming stale upgrade lock');
    expect(drainCalls).toBe(1);
    expect(existsSync(markerFile)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('stops service, rolls back symlink & SQLite, and re-runs restartCmd to recover previous release on /healthz mismatch', async () => {
    const repoDir = createFakeRepo('2.7.3');
    const homeDir = createTempDir('pegas-upgrade-rollback-');
    const runtimeDir = path.join(homeDir, 'runtime');
    const prevReleaseDir = path.join(runtimeDir, 'releases', 'prev-2.7.2');
    mkdirSync(prevReleaseDir, { recursive: true });
    const currentLink = path.join(runtimeDir, 'current');
    symlinkSync(prevReleaseDir, currentLink);
    // Plant a stale .rollback symlink to ensure rollback cleans it before symlinkSync
    symlinkSync('/tmp/stale-rollback-target', `${currentLink}.rollback`);

    // Seed SQLite DB with known pre-upgrade row
    const dbPath = path.join(homeDir, 'pegas.sqlite');
    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec('PRAGMA journal_mode=WAL;');
    seedDb.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES (1);');
    seedDb.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES (\'state\', \'before-upgrade\');');
    seedDb.close();

    let healthzCalls = 0;
    // Mock server returns stale old version 2.7.2 -> fails new release check (expects 2.7.3), passes rollback healthz
    const { baseUrl } = await startMockServer((url, method) => {
      if (url === '/internal/drain' && method === 'POST') {
        return { status: 200, body: { draining: true, activeRuns: 0 } };
      }
      if (url === '/healthz') {
        healthzCalls += 1;
        return { status: 200, body: { ok: true, version: '2.7.2' } };
      }
      return { status: 404, body: {} };
    });

    const eventLog = path.join(homeDir, 'lifecycle.log');
    const stopScript = `require('node:fs').appendFileSync(${JSON.stringify(eventLog)}, 'stop\\n')`;
    // Simulate new release mutating SQLite + leaving -wal/-shm; when rolled back to prevReleaseDir, restart recovers cleanly
    const restartScript = [
      `const { DatabaseSync } = require('node:sqlite');`,
      `const { appendFileSync, readlinkSync, writeFileSync } = require('node:fs');`,
      `const target = readlinkSync(${JSON.stringify(currentLink)});`,
      `appendFileSync(${JSON.stringify(eventLog)}, 'restart:' + target + '\\n');`,
      `if (target !== ${JSON.stringify(prevReleaseDir)}) {`,
      `  const db = new DatabaseSync(${JSON.stringify(dbPath)});`,
      `  db.exec("UPDATE kv SET v = 'corrupted-by-failed-release' WHERE k = 'state'");`,
      `  db.close();`,
      `  writeFileSync(${JSON.stringify(`${dbPath}-wal`)}, 'stale-wal');`,
      `  writeFileSync(${JSON.stringify(`${dbPath}-shm`)}, 'stale-shm');`,
      `}`,
    ].join(' ');

    const res = await runUpgrade({
      cwd: repoDir,
      home: homeDir,
      baseUrl,
      token: 'test-token',
      args: [
        '--stop-cmd', `node -e ${JSON.stringify(stopScript)}`,
        '--restart-cmd', `node -e ${JSON.stringify(restartScript)}`,
      ],
    });

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('rolled back to previous release');
    expect(readlinkSync(currentLink)).toBe(prevReleaseDir);
    expect(existsSync(`${currentLink}.rollback`)).toBe(false);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const events = readFileSync(eventLog, 'utf-8').trim().split('\n');
    expect(events).toHaveLength(3);
    expect(events[0].startsWith('restart:')).toBe(true);
    expect(events[0]).not.toBe(`restart:${prevReleaseDir}`);
    expect(events[1]).toBe('stop');
    expect(events[2]).toBe(`restart:${prevReleaseDir}`);
    // 2 attempts for failed new release + 1 probe confirming recovered old release
    expect(healthzCalls).toBe(3);

    const restoredDb = new DatabaseSync(dbPath);
    const row = restoredDb.prepare("SELECT v FROM kv WHERE k = 'state'").get() as { v: string } | undefined;
    restoredDb.close();
    expect(row?.v).toBe('before-upgrade');
  });

  it('handles PEGAS_HEALTHZ_ATTEMPTS=notanumber without crashing or skipping healthz probe', async () => {
    const repoDir = createFakeRepo('2.7.3');
    const homeDir = createTempDir('pegas-upgrade-nan-');
    let healthzCalls = 0;
    const { baseUrl } = await startMockServer((url) => {
      if (url === '/healthz') {
        healthzCalls += 1;
        return { status: 200, body: { ok: true, version: '2.7.3' } };
      }
      return { status: 404, body: {} };
    });

    const res = await runUpgrade({
      cwd: repoDir,
      home: homeDir,
      baseUrl,
      args: ['--skip-drain'],
      extraEnv: {
        PEGAS_HEALTHZ_ATTEMPTS: 'notanumber',
        PEGAS_HEALTHZ_INTERVAL_MS: '20',
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(healthzCalls).toBe(1);
  });

  it('removes dangling current symlink on failed first deployment when no previous release exists', async () => {
    const repoDir = createFakeRepo('2.7.3');
    const homeDir = createTempDir('pegas-upgrade-first-fail-');
    const currentLink = path.join(homeDir, 'runtime', 'current');
    const restartLog = path.join(homeDir, 'restart-count.log');
    const restartSnippet = `require('node:fs').appendFileSync(${JSON.stringify(restartLog)}, 'run\\n')`;

    const { baseUrl } = await startMockServer((url) => {
      if (url === '/healthz') return { status: 503, body: { ok: false } };
      return { status: 404, body: {} };
    });

    const res = await runUpgrade({
      cwd: repoDir,
      home: homeDir,
      baseUrl,
      args: [
        '--skip-drain',
        '--restart-cmd', `node -e ${JSON.stringify(restartSnippet)}`,
      ],
    });

    expect(res.status).not.toBe(0);
    expect(symlinkExists(currentLink)).toBe(false);
    // Should NOT re-run restartCmd when there is no previous release to recover
    expect(readFileSync(restartLog, 'utf-8').trim().split('\n')).toHaveLength(1);
  });
});
