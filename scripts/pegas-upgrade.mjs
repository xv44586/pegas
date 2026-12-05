#!/usr/bin/env node
import { execFileSync, execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { getBridgeAddress } from '../server/src/bridge/transport.ts';
import { assertCompiledMigrations, readSourceMigrations } from './migration-artifacts.mjs';

function parseArgs(argv) {
  const options = {
    skipDrain: false,
    force: false,
    skipBuild: process.env.PEGAS_SKIP_BUILD === '1',
    stop: process.env.PEGAS_STOP_CMD?.trim(),
    start: process.env.PEGAS_RESTART_CMD?.trim(),
    rollback: process.env.PEGAS_ROLLBACK_CMD?.trim(),
  };
  const switches = { '--skip-drain': 'skipDrain', '--force': 'force', '--skip-build': 'skipBuild' };
  const commands = { '--stop-cmd': 'stop', '--restart-cmd': 'start', '--rollback-cmd': 'rollback' };
  for (let i = 0; i < argv.length; i += 1) {
    const [arg, inlineValue] = argv[i].split(/=(.*)/s, 2);
    if (Object.hasOwn(switches, arg) && inlineValue === undefined) options[switches[arg]] = true;
    else if (Object.hasOwn(commands, arg)) options[commands[arg]] = (inlineValue ?? argv[++i] ?? '').trim();
    else if (arg !== '--install-deps') throw new Error(`Unknown upgrade option: ${arg}`);
  }
  return options;
}

function boundedSetting(name, fallback, min, max) {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;
}

const options = parseArgs(process.argv.slice(2));
const sourceDir = process.cwd();
const configuredHome = process.env.PEGAS_HOME?.trim();
const home = resolve(configuredHome?.startsWith('~/') ? join(homedir(), configuredHome.slice(2)) : configuredHome || join(homedir(), '.pegas'));
const runtime = join(home, 'runtime');
const releases = join(runtime, 'releases');
const backups = join(home, 'backups');
const lock = join(runtime, '.upgrade.lock');
const stage = join(runtime, '.staged-release');
const current = join(runtime, 'current');
const previous = join(runtime, 'previous');
const database = join(home, 'pegas.sqlite');
const baseUrl = new URL(process.env.PEGAS_BASE_URL ?? 'http://127.0.0.1:4310');
if (!['http:', 'https:'].includes(baseUrl.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(baseUrl.hostname)) {
  throw new Error('Upgrade requires a loopback service URL on this host.');
}
const token = process.env.PEGAS_API_TOKEN?.trim();
const attempts = boundedSetting('PEGAS_HEALTHZ_ATTEMPTS', 15, 1, 120);
const interval = boundedSetting('PEGAS_HEALTHZ_INTERVAL_MS', 1000, 10, 10_000);
const requestTimeout = boundedSetting('PEGAS_UPGRADE_REQUEST_TIMEOUT_MS', 2000, 100, 30_000);
const commandTimeout = boundedSetting('PEGAS_UPGRADE_COMMAND_TIMEOUT_MS', 30_000, 100, 120_000);
const id = randomUUID();
const lockOwner = JSON.stringify({ pid: process.pid, id, startedAt: new Date().toISOString() });

async function request(path, method = 'GET', body) {
  try {
    const response = await fetch(new URL(path, baseUrl), {
      method, redirect: 'error', signal: AbortSignal.timeout(requestTimeout),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return null;
    throw error;
  }
}

async function usesV3(status) {
  if (typeof status?.routingV3 === 'boolean') return status.routingV3;
  const settings = await request('/v1/settings').catch(() => null);
  if (settings?.status !== 200) return;
  if (typeof settings.body.routingV3 === 'boolean') return settings.body.routingV3;
  // Versions before the routing flag expose their legacy executor registry in settings.
  if (Array.isArray(settings.body.executors)
      && settings.body.executors.some(executor => executor?.id === 'builtin' || executor?.id === 'dsh')) return false;
}

async function waitFor(label, check) {
  let failure;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      failure = error;
    }
    if (i + 1 < attempts) await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}.`, { cause: failure });
}

function readPointer(path) {
  try { return readlinkSync(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function replacePointer(path, target) {
  if (target === null) {
    if (readPointer(path) !== null) unlinkSync(path);
    return;
  }
  const temporary = `${path}.${id}`;
  symlinkSync(target, temporary);
  try { renameSync(temporary, path); } finally {
    if (lstatSync(temporary, { throwIfNoEntry: false })) unlinkSync(temporary);
  }
}

function runHook(command, target) {
  execSync(command, {
    timeout: commandTimeout, stdio: 'inherit',
    env: { ...process.env, PEGAS_HOME: home, PEGAS_RELEASE_DIR: target === null ? sourceDir : resolve(runtime, target) },
  });
}

function buildCandidate() {
  const revision = process.env.PEGAS_RELEASE_SHA?.trim()
    || execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(revision)) throw new Error('Invalid release revision.');
  if (!options.skipBuild) execFileSync('pnpm', ['build'], { stdio: 'inherit' });
  const migrations = readSourceMigrations(join(sourceDir, 'server', 'src', 'storage', 'migrations'));
  assertCompiledMigrations(migrations, join(sourceDir, 'server', 'dist', 'storage', 'migrations'));
  const target = join(releases, `${revision}-${id}`);
  mkdirSync(target, { mode: 0o700 });
  for (const name of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) copyFileSync(name, join(target, name));
  for (const workspace of ['packages/contracts', 'server', 'web', 'desktop']) {
    if (!existsSync(join(workspace, 'package.json'))) continue;
    mkdirSync(join(target, workspace), { recursive: true });
    copyFileSync(join(workspace, 'package.json'), join(target, workspace, 'package.json'));
    if (existsSync(join(workspace, 'dist'))) cpSync(join(workspace, 'dist'), join(target, workspace, 'dist'), { recursive: true });
  }
  writeFileSync(join(target, 'pegas-release.json'), JSON.stringify({ id, revision }), { mode: 0o600 });
  execFileSync('pnpm', ['install', '--prod', '--frozen-lockfile', '--ignore-scripts'], { cwd: target, stdio: 'inherit' });
  const entry = join(target, 'server', 'dist', 'index.js');
  if (!existsSync(entry)) throw new Error('Candidate is missing the compiled service entry.');
  execFileSync(process.execPath, ['--input-type=module', '-e',
    "await Promise.all(['@pegas/contracts', 'zod', 'cron-parser', 'mdast-util-from-markdown', 'unist-util-visit'].map(id => import(id)));"],
  { cwd: join(target, 'server'), stdio: 'inherit' });
  const version = process.env.PEGAS_EXPECTED_VERSION?.trim()
    ?? JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).version;
  return { target, version };
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

async function withDatabaseReservation(pid, operation) {
  const bridgeSocket = getBridgeAddress(home);
  const reservation = await waitFor('service stop and exclusive database access', async () => {
    if (processAlive(pid) || await request('/healthz')) return null;
    const socket = createServer((connection) => connection.end());
    return new Promise((accept, reject) => {
      socket.once('error', reject);
      socket.listen(bridgeSocket, () => accept(socket));
    });
  });
  try { return operation(); } finally {
    await new Promise((done) => reservation.close(done));
  }
}

function backupDatabase(path) {
  const existing = lstatSync(database, { throwIfNoEntry: false });
  if (!existing) return;
  if (!existing.isFile()) throw new Error('SQLite database must be a regular file.');
  const db = new DatabaseSync(database);
  try { db.prepare('VACUUM INTO ?').run(path); } finally { db.close(); }
}

function restoreDatabase(backup) {
  const archive = join(backups, `failed-${id}`);
  mkdirSync(archive, { mode: 0o700 });
  const parts = ['', '-wal', '-shm'].filter((suffix) => existsSync(database + suffix));
  for (const suffix of parts) copyFileSync(database + suffix, join(archive, `pegas.sqlite${suffix}`));
  const file = `${database}.${id}.restore`;
  if (existsSync(backup)) copyFileSync(backup, file);
  for (const suffix of parts.filter(Boolean)) unlinkSync(database + suffix);
  if (existsSync(file)) renameSync(file, database);
  else if (parts.includes('')) unlinkSync(database);
}

function readStage() {
  try { return JSON.parse(readFileSync(stage, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function main() {
  if (!token) throw new Error('PEGAS_API_TOKEN is required for verified upgrade control.');
  if (!options.stop || !options.start) throw new Error('Upgrade requires both --stop-cmd and --restart-cmd.');
  mkdirSync(releases, { recursive: true, mode: 0o700 });
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  try { writeFileSync(lock, lockOwner, { flag: 'wx', mode: 0o600 }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Upgrade lock already exists at ${lock}. Verify its owner is stopped before manual recovery.`);
  }

  let keepLock = false;
  let oldTarget;
  let oldService;
  let oldStatus;
  let oldUsesV3 = false;
  let drainRequested = false;
  let oldStopped = false;
  let stageOwned = false;
  let candidate;
  let candidateStarted = false;
  let activating = false;
  const backup = join(backups, `pegas-${id}.sqlite`);
  const restartOld = async () => {
    if (!oldService) return;
    runHook(options.rollback || options.start, oldTarget);
    await waitFor('restored service health', async () => {
      const health = await request('/healthz');
      return health?.status === 200 && health.body.ok === true && health.body.draining !== true
        && (health.body.releaseId ?? null) === (oldStatus?.releaseId ?? oldService.body.releaseId ?? null)
        && (!oldUsesV3 || await usesV3((await request('/internal/upgrade-status'))?.body));
    });
  };
  try {
    if (lstatSync(stage, { throwIfNoEntry: false })) throw new Error('A staged release needs recovery before upgrade.');
    oldTarget = readPointer(current);
    readPointer(previous);
    candidate = buildCandidate();
    oldService = await request('/healthz');
    const status = oldService ? await request('/internal/upgrade-status') : null;
    if (status?.status === 200 && typeof status.body.instanceId === 'string') oldStatus = status.body;
    if (oldService) {
      oldUsesV3 = await usesV3(oldStatus);
      if (oldUsesV3 === undefined) throw new Error('Could not confirm the active service routing mode.');
    }
    if (oldService && !oldTarget && !options.rollback) {
      throw new Error('Upgrade from an unmanaged service requires --rollback-cmd to recover the original process.');
    }
    if (oldService && !options.skipDrain) {
      if (!oldStatus) throw new Error('Old service lacks a resumable drain API. Use --skip-drain with a verified stop command.');
      if (oldStatus.draining) throw new Error('Old service is already draining. Recover it before upgrading.');
      drainRequested = true;
      const drained = await request('/internal/drain', 'POST');
      if (drained?.status !== 200 || drained.body.instanceId !== oldStatus.instanceId) throw new Error('Drain did not confirm old service identity.');
      if (!options.force) await waitFor('all old service work to drain', async () => {
        const state = await request('/internal/upgrade-status');
        return state?.body.instanceId === oldStatus.instanceId && state.body.draining === true
          && state.body.activeRuns === 0 && state.body.activeWrites === 0 && state.body.activeBackground === 0;
      });
    }
    if (oldService) runHook(options.stop, oldTarget);
    await withDatabaseReservation(oldStatus?.pid, () => {
      oldStopped = true;
      backupDatabase(backup);
      writeFileSync(stage, JSON.stringify({ id }), { flag: 'wx', mode: 0o600 });
      stageOwned = true;
      replacePointer(current, candidate.target);
    });

    candidateStarted = true;
    runHook(options.start, candidate.target);
    const staged = await waitFor('staged candidate identity and health', async () => {
      const health = await request('/healthz');
      if (!health || health.body.releaseId !== id || health.body.draining !== true) return null;
      const state = await request('/internal/upgrade-status');
      if (state?.status !== 200 || state.body.releaseId !== id || state.body.draining !== true
        || typeof state.body.instanceId !== 'string' || state.body.instanceId === oldStatus?.instanceId) return null;
      return health.status === 200 && health.body.ok === true
        && (!candidate.version || health.body.version === candidate.version) && state.body;
    });
    if (oldUsesV3 && !await usesV3(staged)) {
      throw new Error('Candidate did not retain the active V3 runtime.');
    }
    if (oldTarget !== null) replacePointer(previous, oldTarget);
    activating = true;
    await waitFor('durable candidate activation', async () => {
      let state = await request('/internal/upgrade-status');
      if (state?.status !== 200 || state.body.releaseId !== id || (oldUsesV3 && !await usesV3(state.body))) return null;
      if (state.body.draining === true && readStage()?.id === id) {
        state = await request('/internal/resume', 'POST', { instanceId: state.body.instanceId }).catch(() => null);
      }
      return state?.status === 200 && state.body.releaseId === id && state.body.draining === false
        && !readStage() && (!oldUsesV3 || await usesV3(state.body));
    });
    console.log(`[pegas-upgrade] promoted ${id} successfully.`);
  } catch (error) {
    if (activating) {
      keepLock = true;
      throw new Error('Activation outcome is uncertain. Candidate data and recovery state were retained.', { cause: error });
    }
    try {
      if (stageOwned) {
        const state = candidateStarted ? await request('/internal/upgrade-status').catch(() => null) : null;
        const marker = readStage();
        if (marker?.id !== id) throw new Error('Staged release ownership changed before rollback.');
        const mayRestore = Number.isSafeInteger(marker.pid)
          && (!state || (state.status === 200 && state.body.releaseId === id && state.body.draining === true));
        if (candidateStarted) runHook(options.stop, candidate.target);
        await withDatabaseReservation(state?.body.pid ?? marker.pid, () => {
          if (readStage()?.id !== id) throw new Error('Staged release ownership changed before database restore.');
          if (mayRestore) restoreDatabase(backup);
          replacePointer(current, oldTarget);
          unlinkSync(stage);
        });
      }
      if (oldStopped) await restartOld();
      else if (drainRequested) {
        const resumed = await request('/internal/resume', 'POST', { instanceId: oldStatus.instanceId });
        if (resumed?.status !== 200 || resumed.body.instanceId !== oldStatus.instanceId || resumed.body.draining !== false) {
          throw new Error('Old service did not resume.');
        }
      }
    } catch (recoveryError) {
      keepLock = true;
      throw new Error(`Automatic recovery halted. Database files and the upgrade lock were retained at ${home}.`, {
        cause: new AggregateError([error, recoveryError]),
      });
    }
    throw new Error(stageOwned ? 'Candidate failed. Previous release pointer restored.' : 'Upgrade stopped before promotion.', { cause: error });
  } finally {
    if (!keepLock && existsSync(lock) && readFileSync(lock, 'utf8') === lockOwner) unlinkSync(lock);
  }
}

await main();
