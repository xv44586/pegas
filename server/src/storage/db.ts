import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export class TransactionManager {
  readonly db: DatabaseSync;
  #depth = 0;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.#applyPendingMigrations();
  }

  run<T>(fn: () => T): T {
    const sp = `sp_${this.#depth}`;
    if (this.#depth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${sp}`);
    }
    this.#depth += 1;
    try {
      const result = fn();
      this.#depth -= 1;
      if (this.#depth === 0) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
      return result;
    } catch (err) {
      this.#depth -= 1;
      if (this.#depth === 0) {
        this.db.exec('ROLLBACK');
      } else {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
      throw err;
    }
  }

  currentSchemaVersion(): number {
    const hasTable = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    if (!hasTable) return 0;
    const row = this.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null };
    return row?.v ?? 0;
  }

  #applyPendingMigrations(): void {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const current = this.currentSchemaVersion();
    const pending = files
      .map((file) => ({ version: Number(file.split('_')[0]), file }))
      .filter((m) => Number.isInteger(m.version) && m.version > current);
    if (pending.length === 0) return;

    this.run(() => {
      for (const m of pending) {
        const sql = readFileSync(join(MIGRATIONS_DIR, m.file), 'utf-8');
        this.db.exec(sql);
        this.db
          .prepare('INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(m.version, new Date().toISOString());
      }
    });
  }

  close(): void {
    this.db.close();
  }
}
