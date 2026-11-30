#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const home = process.env.PEGAS_HOME ?? join(homedir(), '.pegas');
const runtimeDir = join(home, 'runtime');
const releasesDir = join(runtimeDir, 'releases');
const backupsDir = join(home, 'backups');
const lockPath = join(runtimeDir, '.upgrade.lock');
const dbPath = join(home, 'pegas.sqlite');
const baseUrl = process.env.PEGAS_BASE_URL ?? 'http://127.0.0.1:4310';
const token = process.env.PEGAS_API_TOKEN ?? '';

mkdirSync(releasesDir, { recursive: true, mode: 0o700 });
mkdirSync(backupsDir, { recursive: true, mode: 0o700 });

writeFileSync(lockPath, String(process.pid), { flag: 'wx' });

async function requestJson(path, method = 'GET') {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

try {
  if (token) {
    const drain = await requestJson('/internal/drain', 'POST');
    if (drain.body.activeRuns > 0 && !process.argv.includes('--force')) {
      throw new Error(`Refusing upgrade: ${drain.body.activeRuns} active run(s). Pass --force to override.`);
    }
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = join(backupsDir, `pegas-${ts}.sqlite`);
  let preSchemaVersion = 0;
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get();
    preSchemaVersion = Number(row?.v ?? 0);
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    db.close();
  }

  const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf-8' }).trim();
  const targetDir = join(releasesDir, `${sha}-${ts}`);
  execFileSync('pnpm', ['build'], { stdio: 'inherit' });
  mkdirSync(targetDir, { recursive: true });
  execFileSync('cp', ['-R', 'packages', 'server', 'web', 'package.json', 'pnpm-workspace.yaml', targetDir]);

  const currentLink = join(runtimeDir, 'current');
  const previousLink = join(runtimeDir, 'previous');
  const prevTarget = existsSync(currentLink) ? readlinkSync(currentLink) : null;
  if (prevTarget) {
    if (existsSync(previousLink)) rmSync(previousLink, { force: true });
    symlinkSync(prevTarget, previousLink);
  }
  const tmpLink = `${currentLink}.next`;
  if (existsSync(tmpLink)) rmSync(tmpLink, { force: true });
  symlinkSync(targetDir, tmpLink);
  renameSync(tmpLink, currentLink);

  let healthy = false;
  for (let i = 0; i < 15; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const check = await requestJson('/healthz').catch(() => ({ status: 0, body: {} }));
    if (check.status === 200 && check.body.ok) {
      healthy = true;
      break;
    }
  }
  if (!healthy) {
    if (existsSync(dbPath) && existsSync(backupPath)) {
      const db = new DatabaseSync(dbPath);
      const nowVer = Number(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v ?? 0);
      db.close();
      if (nowVer > preSchemaVersion) {
        renameSync(dbPath, `${dbPath}.failed-${ts}`);
        for (const ext of ['-wal', '-shm']) {
          if (existsSync(dbPath + ext)) rmSync(dbPath + ext, { force: true });
        }
        renameSync(backupPath, dbPath);
      }
    }
    if (prevTarget) {
      const rollbackTmp = `${currentLink}.rollback`;
      symlinkSync(prevTarget, rollbackTmp);
      renameSync(rollbackTmp, currentLink);
    }
    throw new Error('New release failed /healthz within 15s; rolled back to previous release.');
  }
  console.log(`[pegas-upgrade] promoted ${sha} successfully.`);
} finally {
  if (existsSync(lockPath)) rmSync(lockPath, { force: true });
}
