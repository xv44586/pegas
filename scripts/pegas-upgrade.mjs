#!/usr/bin/env node
import { execFileSync, execSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function parseArgs(argv) {
  let skipDrain = false;
  let force = false;
  let skipBuild = process.env.PEGAS_SKIP_BUILD === '1';
  let installDeps = process.env.PEGAS_INSTALL_DEPS === '1';
  let restartCmd = process.env.PEGAS_RESTART_CMD ?? '';
  let stopCmd = process.env.PEGAS_STOP_CMD ?? '';
  let rollbackCmd = process.env.PEGAS_ROLLBACK_CMD ?? '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-drain') skipDrain = true;
    else if (arg === '--force') force = true;
    else if (arg === '--skip-build') skipBuild = true;
    else if (arg === '--install-deps') installDeps = true;
    else if (arg === '--restart-cmd' && i + 1 < argv.length) {
      restartCmd = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--restart-cmd=')) {
      restartCmd = arg.slice('--restart-cmd='.length);
    } else if (arg === '--stop-cmd' && i + 1 < argv.length) {
      stopCmd = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--stop-cmd=')) {
      stopCmd = arg.slice('--stop-cmd='.length);
    } else if (arg === '--rollback-cmd' && i + 1 < argv.length) {
      rollbackCmd = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--rollback-cmd=')) {
      rollbackCmd = arg.slice('--rollback-cmd='.length);
    }
  }
  return {
    skipDrain,
    force,
    skipBuild,
    installDeps,
    restartCmd: restartCmd.trim(),
    stopCmd: stopCmd.trim(),
    rollbackCmd: rollbackCmd.trim(),
  };
}

function parseBoundedNumber(raw, fallback, min) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.trunc(parsed));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

function parseLockRecord(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return { pid: NaN, startedAt: null };
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'number') return { pid: parsed, startedAt: null };
    if (parsed && typeof parsed === 'object') {
      return {
        pid: Number(parsed.pid),
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
      };
    }
  } catch {
    const legacyPid = Number(trimmed);
    if (Number.isInteger(legacyPid)) return { pid: legacyPid, startedAt: null };
  }
  return { pid: NaN, startedAt: null };
}

function acquireUpgradeLock(lockPath) {
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 });
      return;
    } catch (err) {
      if (!err || typeof err !== 'object' || err.code !== 'EEXIST') throw err;
      const existingRaw = existsSync(lockPath) ? readFileSync(lockPath, 'utf-8') : '';
      const existing = parseLockRecord(existingRaw);
      if (isPidAlive(existing.pid)) {
        throw new Error(
          `Refusing upgrade: lock held by active process pid=${existing.pid}${existing.startedAt ? ` (startedAt=${existing.startedAt})` : ''}.`,
        );
      }
      console.warn(
        `[pegas-upgrade] reclaiming stale upgrade lock (pid=${Number.isFinite(existing.pid) ? existing.pid : 'unknown'}).`,
      );
      rmSync(lockPath, { force: true });
    }
  }
  throw new Error(`Failed to acquire upgrade lock at ${lockPath}.`);
}

function readSymlinkSafe(linkPath) {
  try {
    return readlinkSync(linkPath);
  } catch {
    return null;
  }
}

function resolveReleaseSha() {
  if (process.env.PEGAS_RELEASE_SHA) return process.env.PEGAS_RELEASE_SHA.trim();
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf-8' }).trim();
  } catch {
    return 'nogit';
  }
}

function resolveExpectedVersion() {
  if (process.env.PEGAS_EXPECTED_VERSION !== undefined) {
    return process.env.PEGAS_EXPECTED_VERSION.trim();
  }
  if (!existsSync('package.json')) return '';
  try {
    const pkg = JSON.parse(readFileSync('package.json', 'utf-8'));
    return typeof pkg.version === 'string' ? pkg.version.trim() : '';
  } catch {
    return '';
  }
}

const args = parseArgs(process.argv.slice(2));
const home = process.env.PEGAS_HOME ?? join(homedir(), '.pegas');
const runtimeDir = join(home, 'runtime');
const releasesDir = join(runtimeDir, 'releases');
const backupsDir = join(home, 'backups');
const lockPath = join(runtimeDir, '.upgrade.lock');
const dbPath = join(home, 'pegas.sqlite');
const baseUrl = process.env.PEGAS_BASE_URL ?? 'http://127.0.0.1:4310';
const token = (process.env.PEGAS_API_TOKEN ?? '').trim();
const healthzAttempts = parseBoundedNumber(process.env.PEGAS_HEALTHZ_ATTEMPTS, 15, 1);
const healthzIntervalMs = parseBoundedNumber(process.env.PEGAS_HEALTHZ_INTERVAL_MS, 1000, 10);

mkdirSync(releasesDir, { recursive: true, mode: 0o700 });
mkdirSync(backupsDir, { recursive: true, mode: 0o700 });

let lockAcquired = false;

async function requestJson(path, method = 'GET') {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function rollbackRelease({
  currentLink,
  prevTarget,
  dbPath: targetDbPath,
  backupPath,
  ts,
  stopCmd,
  restartCmd,
  rollbackCmd,
}) {
  if (stopCmd) {
    try {
      execSync(stopCmd, { stdio: 'inherit' });
    } catch (stopErr) {
      console.warn(
        `[pegas-upgrade] stop command failed during rollback (continuing): ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`,
      );
    }
  }

  if (existsSync(backupPath)) {
    if (existsSync(targetDbPath)) {
      renameSync(targetDbPath, `${targetDbPath}.failed-${ts}`);
    }
    for (const ext of ['-wal', '-shm']) {
      rmSync(targetDbPath + ext, { force: true });
    }
    renameSync(backupPath, targetDbPath);
  }

  if (prevTarget) {
    const rollbackTmp = `${currentLink}.rollback`;
    rmSync(rollbackTmp, { force: true });
    symlinkSync(prevTarget, rollbackTmp);
    renameSync(rollbackTmp, currentLink);
  } else {
    rmSync(currentLink, { force: true });
    return;
  }

  const recoveryCmd = rollbackCmd || restartCmd;
  if (!recoveryCmd) return;

  try {
    execSync(recoveryCmd, { stdio: 'inherit' });
  } catch (recoveryErr) {
    console.error(
      `[pegas-upgrade] rollback restart command failed: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}`,
    );
    return;
  }

  let rollbackHealthy = false;
  for (let i = 0; i < healthzAttempts; i += 1) {
    await new Promise((r) => setTimeout(r, healthzIntervalMs));
    const check = await requestJson('/healthz').catch(() => ({ status: 0, body: {} }));
    if (check.status === 200 && check.body?.ok === true) {
      rollbackHealthy = true;
      break;
    }
  }
  if (!rollbackHealthy) {
    console.warn('[pegas-upgrade] previous release did not report healthy on /healthz after rollback restart.');
  }
}

try {
  acquireUpgradeLock(lockPath);
  lockAcquired = true;

  if (!token && !args.skipDrain) {
    throw new Error(
      'Refusing upgrade: PEGAS_API_TOKEN is required to drain active runs. Set PEGAS_API_TOKEN or pass --skip-drain to override.',
    );
  }

  if (token && !args.skipDrain) {
    const drain = await requestJson('/internal/drain', 'POST');
    if (drain.status !== 200) {
      throw new Error(`Refusing upgrade: /internal/drain returned HTTP ${drain.status}.`);
    }
    if (drain.body.activeRuns > 0 && !args.force) {
      throw new Error(`Refusing upgrade: ${drain.body.activeRuns} active run(s). Pass --force to override.`);
    }
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = join(backupsDir, `pegas-${ts}.sqlite`);
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    db.close();
  }

  const sha = resolveReleaseSha();
  const expectedVersion = resolveExpectedVersion();
  const targetDir = join(releasesDir, `${sha}-${ts}`);
  if (!args.skipBuild) {
    execFileSync('pnpm', ['build'], { stdio: 'inherit' });
  }
  mkdirSync(targetDir, { recursive: true });

  const copyCandidates = ['packages', 'server', 'web', 'desktop', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'];
  const toCopy = copyCandidates.filter((entry) => existsSync(entry));
  if (toCopy.length > 0) {
    execFileSync('cp', ['-R', ...toCopy, targetDir]);
  }

  if (existsSync(join(targetDir, 'pnpm-lock.yaml'))) {
    if (args.installDeps) {
      execFileSync('pnpm', ['install', '--prod', '--frozen-lockfile'], { cwd: targetDir, stdio: 'inherit' });
    } else {
      console.log(
        `[pegas-upgrade] copied pnpm-lock.yaml into ${targetDir}; pass --install-deps if production dependencies changed.`,
      );
    }
  }

  const currentLink = join(runtimeDir, 'current');
  const previousLink = join(runtimeDir, 'previous');
  const prevTarget = readSymlinkSafe(currentLink);
  if (prevTarget) {
    rmSync(previousLink, { force: true });
    symlinkSync(prevTarget, previousLink);
  }
  const tmpLink = `${currentLink}.next`;
  rmSync(tmpLink, { force: true });
  symlinkSync(targetDir, tmpLink);
  renameSync(tmpLink, currentLink);

  let healthy = false;
  let lastHealthz = null;
  try {
    if (args.restartCmd) {
      execSync(args.restartCmd, { stdio: 'inherit' });
    }

    for (let i = 0; i < healthzAttempts; i += 1) {
      await new Promise((r) => setTimeout(r, healthzIntervalMs));
      const check = await requestJson('/healthz').catch(() => ({ status: 0, body: {} }));
      lastHealthz = check;
      const versionMatches = !expectedVersion || check.body?.version === expectedVersion;
      if (check.status === 200 && check.body?.ok === true && versionMatches) {
        healthy = true;
        break;
      }
    }
  } catch (restartErr) {
    await rollbackRelease({
      currentLink,
      prevTarget,
      dbPath,
      backupPath,
      ts,
      stopCmd: args.stopCmd,
      restartCmd: args.restartCmd,
      rollbackCmd: args.rollbackCmd,
    });
    throw new Error(
      `Restart command failed; rolled back to previous release. Cause: ${restartErr instanceof Error ? restartErr.message : String(restartErr)}`,
    );
  }

  if (!healthy) {
    await rollbackRelease({
      currentLink,
      prevTarget,
      dbPath,
      backupPath,
      ts,
      stopCmd: args.stopCmd,
      restartCmd: args.restartCmd,
      rollbackCmd: args.rollbackCmd,
    });
    const seenVersion = lastHealthz?.body?.version ?? 'unknown';
    throw new Error(
      `New release failed /healthz check (expected version=${expectedVersion || 'any'}, observed status=${lastHealthz?.status ?? 0}, version=${seenVersion}); rolled back to previous release.`,
    );
  }
  console.log(`[pegas-upgrade] promoted ${sha}${expectedVersion ? ` (v${expectedVersion})` : ''} successfully.`);
} finally {
  if (lockAcquired) {
    rmSync(lockPath, { force: true });
  }
}
