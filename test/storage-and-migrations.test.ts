import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SingleProcessScheduler } from '../server/src/scheduler/scheduler.js';
import { BriefingService } from '../server/src/domain/briefing-service.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
function makeDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-v2-db-'));
  dirs.push(dir);
  return join(dir, 'pegas.sqlite');
}

function makeDb(): { tx: TransactionManager; dbPath: string } {
  const dbPath = makeDbPath();
  return { tx: new TransactionManager(dbPath), dbPath };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Storage, Migrations & Transactions', () => {
  it('creates the current V3 migration and reopens the database', () => {
    const { tx, dbPath } = makeDb();
    expect(tx.currentSchemaVersion()).toBe(1);

    // Verify optional memory expiry fields and their partial index
    const cols = tx.db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>;
    const colNames = cols.map((c) => c.name);
    expect(colNames).toContain('expires_at');
    expect(colNames).toContain('archived_at');

    const idx = tx.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memories_expires_active'")
      .get() as { name: string } | undefined;
    expect(idx?.name).toBe('idx_memories_expires_active');

    const retired = tx.db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name IN ('desks', 'desk_snapshots', 'observe_audit_logs', 'run_feedback')").all();
    expect(retired).toEqual([]);

    // Verify Run lineage columns and index
    const runCols = tx.db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
    expect(runCols.map((c) => c.name)).toEqual(
      expect.arrayContaining(['parent_run_id', 'trigger_kind', 'trigger_instruction']),
    );
    const runIdx = tx.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_runs_task_parent'")
      .get() as { name: string } | undefined;
    expect(runIdx?.name).toBe('idx_runs_task_parent');

    // Verify Outbox read status and index
    const outboxCols = tx.db.prepare('PRAGMA table_info(outbox_messages)').all() as Array<{ name: string }>;
    expect(outboxCols.map((c) => c.name)).toEqual(expect.arrayContaining(['read_at', 'archived_at']));
    const outboxIdx = tx.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_outbox_inbox_feed'")
      .get() as { name: string } | undefined;
    expect(outboxIdx?.name).toBe('idx_outbox_inbox_feed');

    const artifactCols = tx.db.prepare('PRAGMA table_info(artifacts)').all() as Array<{ name: string; notnull: number }>;
    expect(artifactCols).toContainEqual(expect.objectContaining({ name: 'project_json', notnull: 0 }));

    const now = new Date().toISOString();
    tx.run(() => {
      tx.db
        .prepare(`
          INSERT INTO memories (id, scope, project_id, tier, category, content, keywords, status, created_at, updated_at)
          VALUES ('m-legacy', 'user', NULL, 'pinned', 'fact', 'legacy permanent memory', 'legacy', 'active', ?, ?)
        `)
        .run(now, now);
    });
    const row = tx.db
      .prepare("SELECT expires_at, archived_at FROM memories WHERE id = 'm-legacy'")
      .get() as { expires_at: string | null; archived_at: string | null };
    expect(row.expires_at).toBeNull();
    expect(row.archived_at).toBeNull();
    tx.close();

    const tx2 = new TransactionManager(dbPath);
    expect(tx2.currentSchemaVersion()).toBe(1);
    tx2.close();
  });

  it('preserves optional project metadata on artifacts across reopen', () => {
    const { tx, dbPath } = makeDb();
    const db = tx.db;
    const legacyInsert = `
      INSERT INTO artifacts (id, direction, kind, title, file_path, mime_type, sha256, created_at)
      VALUES (?, 'outbound', 'diff', 'existing diff', 'old.diff', 'text/x-diff', 'old-hash', '2026-12-02')
    `;
    db.prepare(legacyInsert).run('pre-upgrade');
    tx.close();

    const upgraded = new TransactionManager(dbPath);
    expect(upgraded.currentSchemaVersion()).toBe(1);
    upgraded.db.prepare(legacyInsert).run('legacy-writer');
    expect(upgraded.db.prepare('SELECT id, project_json FROM artifacts ORDER BY id').all()).toEqual([
      { id: 'legacy-writer', project_json: null },
      { id: 'pre-upgrade', project_json: null },
    ]);
    upgraded.close();
  });

  it('preserves tasks, Run lineage, messages and archive state on V3 reopen', () => {
    const { tx, dbPath } = makeDb();
    const db = tx.db;
    db.exec(`
      INSERT INTO tasks (id, title, intent, workspace_mode_json, executor_id, status, active_run_id, created_at, updated_at)
        VALUES ('legacy-task', 'Existing task', 'Existing request', '{"kind":"none"}', 'mock', 'completed', 'legacy-run', '2026-12-02', '2026-12-02');
      INSERT INTO runs (id, task_id, executor_id, status, created_at)
        VALUES ('legacy-run', 'legacy-task', 'mock', 'completed', '2026-12-02');
      INSERT INTO timeline_events (id, task_id, run_id, source_channel, kind, content, created_at)
        VALUES ('legacy-event', 'legacy-task', 'legacy-run', 'web', 'user_message', 'Existing request', '2026-12-02');
    `);
    tx.close();

    const upgraded = new TransactionManager(dbPath);
    const tasks = new TaskRepository(upgraded, new PrivacyMasker());
    expect(upgraded.currentSchemaVersion()).toBe(1);
    expect(tasks.getTask('legacy-task')).toMatchObject({ status: 'completed', uiArchivedAt: null });
    expect(tasks.listRunsByTask('legacy-task')).toEqual([expect.objectContaining({ id: 'legacy-run', turnId: null })]);
    expect(tasks.getTimelineEventById('legacy-event')).toMatchObject({ runId: 'legacy-run', content: 'Existing request' });
    const archivedAt = tasks.setTaskUiArchived('legacy-task', true)?.uiArchivedAt;
    expect(archivedAt).toEqual(expect.any(String));
    upgraded.close();

    const reopened = new TransactionManager(dbPath);
    const reopenedTasks = new TaskRepository(reopened, new PrivacyMasker());
    expect(reopened.currentSchemaVersion()).toBe(1);
    expect(reopenedTasks.getTask('legacy-task')?.uiArchivedAt).toBe(archivedAt);
    expect(reopenedTasks.setTaskUiArchived('legacy-task', false)?.uiArchivedAt).toBeNull();
    reopened.close();
  });

  it('reopens the current schema without rewriting schedule occurrence stamps', async () => {
    const { tx, dbPath } = makeDb();
    const db = tx.db;
    const schedules = [
      ['due', '2026-04-01T09:00:00-05:00'],
      ['future', '2026-04-01 15:00:00'],
      ['bad', '2026-99-09T00:00:00+05:00'],
      ['cron', '0 5 * * *'],
      ['relative', 'now'],
    ];
    try {
      const insert = db.prepare(`
        INSERT INTO schedules (id, kind, title, cron_or_run_at, next_run_at, created_at, dispatch_mode)
        VALUES (?, 'reminder', 'Legacy fixture', '0 5 * * *', ?, '2026-03-01T00:00:00Z', 'auto')
      `);
      for (const [id, stamp] of schedules) insert.run(id!, stamp!);
    } finally {
      tx.close();
    }

    for (let boot = 0; boot < 2; boot += 1) {
      const upgraded = new TransactionManager(dbPath);
      try {
        expect(upgraded.currentSchemaVersion()).toBe(1);
        expect(upgraded.db.prepare('SELECT id, next_run_at FROM schedules ORDER BY rowid').all())
          .toEqual(schedules.map(([id, next_run_at]) => ({ id, next_run_at })));
        const due = new OpsRepository(upgraded).listDueSchedules('2026-04-01T14:00:00.000Z');
        expect(due.map((item) => item.id).sort()).toEqual(['bad', 'cron', 'due', 'relative']);
        expect(due.find((item) => item.id === 'due')?.nextRunAt).toBe('2026-04-01T09:00:00-05:00');
      } finally {
        upgraded.close();
      }
    }

    const upgraded = new TransactionManager(dbPath);
    try {
      upgraded.db.exec("UPDATE schedules SET enabled = 0 WHERE id != 'due'");
      const projects = new ProjectRepository(upgraded);
      const ops = new OpsRepository(upgraded);
      const masker = new PrivacyMasker();
      const briefing = new BriefingService(projects, new TaskRepository(upgraded, masker), new MemoryRepository(upgraded, masker), ops);
      const alwaysOn = new AlwaysOnRepository(upgraded);
      const stamp = '2026-04-01T09:00:00-05:00';
      const key = `timer:due:${stamp}`;
      alwaysOn.enqueueInbox({
        sourceChannel: 'scheduler', eventType: 'timer_fired', batchKey: 'schedule:due', dedupeKey: key,
        payload: { kind: 'timer_fired', scheduleId: 'due', timerKind: 'schedule', prompt: 'Retained event', scheduledFor: stamp },
      });
      const scheduler = new SingleProcessScheduler(ops, briefing, () => undefined, alwaysOn);
      await scheduler.tick('2026-04-01T14:00:01.000Z');
      expect(upgraded.db.prepare('SELECT dedupe_key FROM event_inbox').all()).toEqual([{ dedupe_key: key }]);
    } finally {
      upgraded.close();
    }
  });

  it('supports nested SAVEPOINT partial rollback without losing outer transaction', () => {
    const { tx } = makeDb();
    const projects = new ProjectRepository(tx);
    const now = new Date().toISOString();

    tx.run(() => {
      projects.upsert({
        id: 'proj-outer',
        name: '智能玩具服务端',
        description: 'outer',
        workspacePaths: [],
        worktreeBootstrapCmd: null,
        defaultExecutor: 'mock',
        mergePolicy: 'manual',
        allowedConnectionIds: [],
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      });

      expect(() =>
        tx.run(() => {
          projects.upsert({
            id: 'proj-inner-fail',
            name: 'Should Rollback',
            description: '',
            workspacePaths: [],
            worktreeBootstrapCmd: null,
            defaultExecutor: 'mock',
            mergePolicy: 'manual',
            allowedConnectionIds: [],
            archivedAt: null,
            createdAt: now,
            updatedAt: now,
          });
          throw new Error('simulated inner failure');
        }),
      ).toThrow('simulated inner failure');
    });

    expect(projects.getById('proj-outer')?.name).toBe('智能玩具服务端');
    expect(projects.getById('proj-inner-fail')).toBeNull();
    tx.close();
  });

  it('deduplicates external Telegram messages and maps reply_to_message_id to taskId', () => {
    const { tx } = makeDb();
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const now = new Date().toISOString();

    tasks.insertTask({
      id: 't-1',
      projectId: null,
      title: '心跳接口',
      intent: '新增心跳接口',
      clarifiedGoal: null,
      workspaceMode: { kind: 'none' },
      executorId: 'mock',
      status: 'running',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: null,
      createdAt: now,
      updatedAt: now,
    });

    const first = tasks.insertTimelineEvent({
      id: 'ev-1',
      taskId: 't-1',
      runId: null,
      sourceChannel: 'telegram',
      externalMessageId: 'tg-msg-42',
      kind: 'user_message',
      content: '心跳超时改成15秒',
      steerConsumedByRunId: null,
      metadata: {},
      createdAt: now,
    });
    const duplicate = tasks.insertTimelineEvent({
      id: 'ev-2',
      taskId: 't-1',
      runId: null,
      sourceChannel: 'telegram',
      externalMessageId: 'tg-msg-42',
      kind: 'user_message',
      content: '心跳超时改成15秒（重复投递）',
      steerConsumedByRunId: null,
      metadata: {},
      createdAt: now,
    });

    expect(first).toBe(true);
    expect(duplicate).toBe(false);
    expect(tasks.findTaskIdByExternalMessage('telegram', 'tg-msg-42')).toBe('t-1');
    tx.close();
  });
});
