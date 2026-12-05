import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { waitForLocalBackend } from '../desktop/src/shell-helpers.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { getBridgeAddress } from '../server/src/bridge/transport.js';
import { MemoryService } from '../server/src/domain/memory-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';

it('rejects an existing V2 version-one database without writing to it', () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-old-v2-'));
  const path = join(home, 'pegas.sqlite');
  try {
    const old = new DatabaseSync(path);
    try {
      old.exec(readFileSync(new URL('./fixtures/legacy-v2-initial.sql', import.meta.url), 'utf8'));
      old.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run('2026-12-01T00:00:00.000Z');
    } finally {
      old.close();
    }
    const before = readFileSync(path);
    expect(() => {
      const service = new TransactionManager(path);
      service.close();
    }).toThrow(/V2.*reset-v2/s);
    expect(readFileSync(path)).toEqual(before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('refuses an unrelated SQLite database without treating it as fresh', () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-foreign-sqlite-'));
  const path = join(home, 'pegas.sqlite');
  try {
    const foreign = new DatabaseSync(path);
    foreign.exec('CREATE TABLE external_notes (body TEXT); INSERT INTO external_notes VALUES (\'keep\');');
    foreign.close();
    const before = readFileSync(path);
    expect(() => {
      const service = new TransactionManager(path);
      service.close();
    }).toThrow(/unrecognized/i);
    expect(readFileSync(path)).toEqual(before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('fails closed for unmarked V3 and foreign empty databases with an initialized header', () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-db-identity-'));
  try {
    const path = join(home, 'pegas.sqlite');
    const init = new TransactionManager(path);
    init.db.exec('PRAGMA application_id = 0');
    init.close();
    expect(() => new TransactionManager(path)).toThrow(/unrecognized/i);
    const emptyPath = join(home, 'foreign-empty.sqlite');
    const initializedOutsidePegas = new DatabaseSync(emptyPath);
    initializedOutsidePegas.exec('PRAGMA user_version = 3');
    initializedOutsidePegas.close();
    expect(() => new TransactionManager(emptyPath)).toThrow(/unrecognized/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('creates one clean V3 schema and preserves rows on repeated startup', () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-new-v3-'));
  const path = join(home, 'pegas.sqlite');
  try {
    const fresh = new TransactionManager(path);
    try {
      expect(fresh.currentSchemaVersion()).toBe(1);
      expect(fresh.db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'desk*' OR name IN ('run_feedback', 'observe_audit_logs')").all())
        .toEqual([]);
      fresh.db.prepare('INSERT INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)').run('test', '"preserve"', '2026-12-05T00:00:00.000Z');
    } finally {
      fresh.close();
    }
    const reopened = new TransactionManager(path);
    try {
      expect(reopened.currentSchemaVersion()).toBe(1);
      expect(reopened.db.prepare("SELECT value_json FROM kv_state WHERE key = 'test'").get()).toMatchObject({ value_json: '"preserve"' });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('preserves an existing file at the old temporary projection path', () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-pinned-stage-'));
  const database = new TransactionManager(':memory:');
  try {
    const masker = new PrivacyMasker();
    const service = new MemoryService(new MemoryRepository(database, masker), masker, home, home);
    const usedTempPath = join(home, `pinned.md.tmp.${process.pid}`);
    writeFileSync(usedTempPath, 'different existing file');
    const projection = service.renderPinnedFile('user', null);
    expect(readFileSync(projection, 'utf8')).toContain('0/15');
    expect(readFileSync(usedTempPath, 'utf8')).toBe('different existing file');
  } finally {
    database.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it('requires explicit confirmation and the Local Bridge lock to reset only the V2 database', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-explicit-reset-'));
  const path = join(home, 'pegas.sqlite');
  const bridge = new LocalBridgeServer(getBridgeAddress(home), join(home, 'tmp'));
  const command = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'server/src/index.ts', 'reset-v2', ...args], {
    env: { ...process.env, PEGAS_HOME: home, PEGAS_API_TOKEN: '', PEGAS_TELEGRAM_BOT_TOKEN: '' },
    encoding: 'utf8', timeout: 5000,
  });
  try {
    const preserved = new Map([
      ['memory/manual.md', '# 手写记忆'], ['registry.yaml', 'version: 3'], ['tools/tool.mjs', '// tool fixture'],
      ['skills/review/SKILL.md', '# 本地技能'], ['projects/supply/manual.md', '# 项目手写记忆'],
      ['repo/main.txt', 'project file bytes'],
    ]);
    for (const [file, contents] of preserved) {
      const target = join(home, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    }
    const staleMemory = ['memory/pinned.md', 'projects/supply/pinned.md'];
    for (const file of staleMemory) writeFileSync(join(home, file), 'V2 generated snapshot');
    const db = new DatabaseSync(path);
    try {
      db.exec(readFileSync(new URL('./fixtures/legacy-v2-initial.sql', import.meta.url), 'utf8'));
      db.exec("INSERT INTO schema_migrations VALUES (1, '2026-12-01'); PRAGMA journal_mode = WAL;");
      db.exec("INSERT INTO schedules (id, kind, title, cron_or_run_at, next_run_at, created_at) VALUES ('v2-reminder', 'reminder', 'old reminder', '2026-12-01', '2026-12-01', '2026-12-01')");
    } finally {
      db.close();
    }
    const original = readFileSync(path);
    expect(command().stderr).toContain('--confirm');
    expect(readFileSync(path)).toEqual(original);
    await bridge.start();
    try {
      expect(command('--confirm').status).toBe(1);
      expect(readFileSync(path)).toEqual(original);
    } finally {
      await bridge.close();
    }
    const outsideReader = new DatabaseSync(path);
    try {
      outsideReader.exec('PRAGMA journal_mode = DELETE; BEGIN;');
      expect(outsideReader.prepare('SELECT count(*) AS n FROM schedules').get()?.n).toBe(1);
      expect(command('--confirm').status).toBe(1);
      expect(existsSync(path)).toBe(true);
    } finally {
      outsideReader.close();
    }
    const reset = command('--confirm');
    expect(reset.status, reset.stderr).toBe(0);
    expect(existsSync(path)).toBe(false);
    const service = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
      env: { ...process.env, PEGAS_HOME: home, PEGAS_API_TOKEN: 'reset-fixture', PEGAS_PORT: '0',
        PEGAS_TELEGRAM_BOT_TOKEN: '', PEGAS_TELEGRAM_ALLOWED_USER_ID: '' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    service.stderr?.resume();
    const stopped = once(service, 'exit');
    try {
      await waitForLocalBackend(service, new AbortController().signal, 7000);
      for (const file of staleMemory) {
        expect(readFileSync(join(home, file), 'utf8')).toContain('0/');
        expect(readFileSync(join(home, file), 'utf8')).not.toContain('V2 generated snapshot');
      }
    } finally {
      if (service.exitCode === null && service.signalCode === null) service.kill('SIGTERM');
      await stopped;
    }
    for (const [file, contents] of preserved) expect(readFileSync(join(home, file), 'utf8')).toBe(contents);
    const fresh = new TransactionManager(path);
    try {
      expect(fresh.db.prepare('SELECT id FROM schedules').all()).toEqual([]);
    } finally {
      fresh.close();
    }
    const v3 = readFileSync(path);
    expect(command('--confirm').status).toBe(1);
    expect(readFileSync(path)).toEqual(v3);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 18_000);
