import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const V3_APPLICATION_ID = 0x50475633;
const legacyTables = [
  'schema_migrations', 'kv_state', 'projects', 'tasks', 'runs', 'timeline_events',
  'artifacts', 'approvals', 'memories', 'memories_fts', 'schedules',
];

function hasV2Shape(db: DatabaseSync, tables: Set<unknown>, version: number): boolean {
  const columns = (table: string) => new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(({ name }) => name));
  const coreTaskFields = columns('tasks');
  const coreRunFields = columns('runs');
  if (!['workspace_mode_json', 'executor_id', 'reopened_count', 'active_run_id'].every((name) => coreTaskFields.has(name))
      || !['lease_expires_at', 'worktree_cleaned_at', 'executor_session_ref'].every((name) => coreRunFields.has(name))) return false;
  const phaseMarkers = [
    coreTaskFields.has('worker_profile'),
    tables.has('event_inbox') && tables.has('outbox_messages'),
    tables.has('desks') && tables.has('desk_snapshots'),
    tables.has('observe_audit_logs') && columns('schedules').has('dispatch_mode'),
    columns('memories').has('expires_at'),
    tables.has('run_feedback'),
    coreRunFields.has('parent_run_id'),
    columns('outbox_messages').has('read_at'),
    columns('artifacts').has('project_json'),
    coreRunFields.has('turn_id'),
    db.prepare("SELECT name FROM sqlite_schema WHERE name = 'idx_schedules_due_instant'").get() !== undefined,
  ];
  return phaseMarkers.every((present, index) => present === (version >= index + 2));
}

export function inspectPegasDatabase(db: DatabaseSync): { lineage: 'empty' | 'v2' | 'v3'; version: number } {
  const { application_id: id } = db.prepare('PRAGMA application_id').get() as { application_id: number };
  const { user_version: userVersion } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  const objects = db.prepare("SELECT name, type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
  if (id === 0 && userVersion === 0 && objects.length === 0) return { lineage: 'empty', version: 0 };
  const tables = new Set(objects.filter(({ type }) => type === 'table').map(({ name }) => name));
  if ((id === 0 || id === V3_APPLICATION_ID) && legacyTables.every((name) => tables.has(name))) {
    const migrations = db.prepare("SELECT name FROM pragma_table_info('schema_migrations') ORDER BY cid").all();
    if (migrations.map(({ name }) => name).join(',') === 'version,applied_at') {
      const rows = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
      if (rows.length > 0 && rows.every(({ version }, index) => version === index + 1)) {
        if (id === V3_APPLICATION_ID) return { lineage: 'v3', version: rows.length };
        if (userVersion === 0 && rows.length <= 12 && hasV2Shape(db, tables, rows.length)) {
          return { lineage: 'v2', version: rows.length };
        }
      }
    }
  }
  throw new Error('Unrecognized Pegas database. The database was left unchanged.');
}

export class TransactionManager {
  // A separate advisory database lets the main database durably commit the filesystem journal
  // while a single workspace operation holds its lock, including during asynchronous publishing.
  static async withWorkspaceLock<T>(path: string, operation: () => T | Promise<T>, busy: () => Error) {
    const lock = new DatabaseSync(path);
    try {
      try { lock.exec('BEGIN IMMEDIATE'); }
      catch (error) {
        if ((error as { errcode?: number }).errcode === 5) throw busy();
        throw error;
      }
      return await operation();
    } finally { lock.close(); }
  }

  readonly db: DatabaseSync;
  #depth = 0;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    try {
      const input = inspectPegasDatabase(this.db);
      if (input.lineage === 'v2') {
        throw new Error('Pegas V2 SQLite detected. Stop Pegas and use the explicit reset-v2 command for this data directory.');
      }
      const migrations = readdirSync(MIGRATIONS_DIR).filter((file) => /^\d{3}_.+\.sql$/.test(file)).sort();
      const latest = Number(migrations.at(-1)?.split('_')[0]);
      if (migrations[0] !== '001_v3_initial.sql' || input.version > latest) {
        throw new Error('The installed Pegas schema cannot open this database version.');
      }
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.#applyPendingMigrations(migrations, input.version);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  run<T>(fn: () => T): T {
    const prevDepth = this.#depth;
    const sp = `sp_${prevDepth}`;
    if (prevDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${sp}`);
    }
    this.#depth = prevDepth + 1;
    let committed = false;
    try {
      const result = fn();
      if (prevDepth === 0) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
      committed = true;
      return result;
    } catch (err) {
      if (!committed) {
        try {
          if (prevDepth === 0) {
            const inTx = (this.db as { isTransaction?: boolean }).isTransaction;
            if (inTx !== false) {
              this.db.exec('ROLLBACK');
            }
          } else {
            this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
            this.db.exec(`RELEASE SAVEPOINT ${sp}`);
          }
        } catch {
          // Ignore rollback failure if SQLite already aborted/rolled back the transaction
        }
      }
      throw err;
    } finally {
      this.#depth = prevDepth;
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

  #applyPendingMigrations(files: string[], current: number): void {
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
