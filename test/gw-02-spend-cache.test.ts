import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlwaysOnRuntime } from '../server/src/domain/always-on-runtime.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { listPendingFollowUpRows } from '../server/src/storage/repositories/task-followup-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const tempDirs: string[] = [];

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-p1-ao-perf-'));
  tempDirs.push(dir);
  const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
  const alwaysOn = new AlwaysOnRepository(tx);
  const ops = new OpsRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  return { dir, tx, alwaysOn, ops, tasks };
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 2 Batch 2B: Always-On reliability & SQLite hot-path performance', () => {
  it('caches OpsRepository.dailySpendUsd with 5s TTL, invalidates on recordUsage, and supports deleteKv', () => {
    const { tx, ops } = createFixture();
    vi.useFakeTimers({ now: new Date('2026-04-01T12:00:00.000Z'), toFake: ['Date'] });
    try {
      const since = '2026-04-01T00:00:00.000Z';
      ops.recordUsage({
        source: 'chat',
        projectId: null,
        taskId: null,
        runId: null,
        executorId: null,
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estimatedCostUsd: 1.25,
      });

      expect(ops.dailySpendUsd(since)).toBeCloseTo(1.25, 6);

      // Direct SQL insert bypassing recordUsage should still hit the 5s in-memory cache
      tx.db
        .prepare(`
          INSERT INTO usage_records (
            source, project_id, task_id, run_id, executor_id, provider, model,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, created_at
          ) VALUES ('chat', NULL, NULL, NULL, NULL, 'openai', 'gpt-4o-mini', 10, 10, 0, 0, 0.50, ?)
        `)
        .run('2026-04-01T12:00:01.000Z');
      expect(ops.dailySpendUsd(since)).toBeCloseTo(1.25, 6);

      // recordUsage must immediately invalidate the cache so the next read reflects all rows
      ops.recordUsage({
        source: 'executor',
        projectId: null,
        taskId: null,
        runId: null,
        executorId: 'mock',
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 20,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estimatedCostUsd: 0.75,
      });
      expect(ops.dailySpendUsd(since)).toBeCloseTo(2.5, 6);

      // After TTL (>5s) expires, direct SQL changes become visible
      tx.db
        .prepare(`
          INSERT INTO usage_records (
            source, project_id, task_id, run_id, executor_id, provider, model,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, created_at
          ) VALUES ('chat', NULL, NULL, NULL, NULL, 'openai', 'gpt-4o-mini', 10, 10, 0, 0, 0.25, ?)
        `)
        .run('2026-04-01T12:00:02.000Z');
      vi.advanceTimersByTime(5_001);
      expect(ops.dailySpendUsd(since)).toBeCloseTo(2.75, 6);

      // deleteKv removes stored keys
      ops.setKv('resume.payload.run-1', { step: 3 });
      expect(ops.getKv<{ step: number }>('resume.payload.run-1')).toEqual({ step: 3 });
      ops.deleteKv('resume.payload.run-1');
      expect(ops.getKv('resume.payload.run-1')).toBeNull();
    } finally {
      tx.close();
    }
  });
});
