import { afterEach, describe, expect, it, vi } from 'vitest';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';

const origin = Date.parse('2026-04-01T00:00:00.000Z');
const isoAt = (offsetMs: number) => new Date(origin + offsetMs).toISOString();

function recordSpend(ops: OpsRepository, amount: number, offsetMs: number) {
  vi.setSystemTime(new Date(isoAt(offsetMs)));
  ops.recordUsage({
    source: 'executor', projectId: null, taskId: null, runId: null, executorId: 'mock',
    provider: 'test', model: 'test', inputTokens: 20, outputTokens: 10,
    cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: amount,
  });
}

function withLedger(test: (tx: TransactionManager, ops: OpsRepository) => void) {
  const tx = new TransactionManager(':memory:');
  try {
    test(tx, new OpsRepository(tx));
  } finally {
    tx.close();
  }
}

afterEach(() => vi.useRealTimers());

describe('GW-02 exact spend queries', () => {
  it('uses one SQL preparation for changing cutoffs and counts entries at the exact boundary', () =>
    withLedger((tx, ops) => {
      const prepare = vi.spyOn(tx.db, 'prepare');
      recordSpend(ops, 1.25, 0);
      recordSpend(ops, 0.75, 17);

      expect(ops.dailySpendUsd(isoAt(0))).toBe(2);
      expect(ops.dailySpendUsd(isoAt(1))).toBe(0.75);
      expect(ops.dailySpendUsd(isoAt(17))).toBe(0.75);
      expect(ops.dailySpendUsd(isoAt(18))).toBe(0);
      const spendStatements = prepare.mock.calls.filter(([sql]) => sql.includes('SUM(estimated_cost_usd)'));
      expect(spendStatements).toHaveLength(1);
    }));

  it('reads new spend immediately and never exposes a rolled-back write', () =>
    withLedger((tx, ops) => {
      const cutoff = isoAt(0);
      recordSpend(ops, 1.25, 1);
      expect(ops.dailySpendUsd(cutoff)).toBe(1.25);

      expect(() => tx.run(() => {
        recordSpend(ops, 0.75, 2);
        expect(ops.dailySpendUsd(cutoff)).toBe(2);
        throw new Error('rollback fixture');
      })).toThrow('rollback fixture');

      expect(ops.dailySpendUsd(cutoff)).toBe(1.25);
      tx.run(() => recordSpend(ops, 0.5, 3));
      expect(ops.dailySpendUsd(cutoff)).toBe(1.75);
    }));
});
