import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
function makeDb(): { tx: TransactionManager; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-v2-db-'));
  dirs.push(dir);
  const dbPath = join(dir, 'pegas.sqlite');
  return { tx: new TransactionManager(dbPath), dbPath };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Storage, Migrations & Transactions', () => {
  it('applies 001_initial.sql cleanly and skips write-lock on subsequent boots', () => {
    const { tx, dbPath } = makeDb();
    expect(tx.currentSchemaVersion()).toBe(4);
    tx.close();

    const tx2 = new TransactionManager(dbPath);
    expect(tx2.currentSchemaVersion()).toBe(4);
    tx2.close();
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
