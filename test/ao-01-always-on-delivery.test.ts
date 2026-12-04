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
  it('applies exponential backoff in failOutboxMessage, moves to dead_letter at max_attempts, and stops starving healthy outbox messages', async () => {
    const { tx, alwaysOn } = createFixture();
    vi.useFakeTimers({ now: new Date('2026-04-01T00:00:00.000Z'), toFake: ['Date'] });
    try {
      const poison = alwaysOn.enqueueOutbox({
        targetChannel: 'telegram',
        priority: 'urgent',
        kind: 'system_alert',
        taskId: null,
        runId: null,
        timelineEventId: null,
        dedupeKey: 'poison-1',
        summaryText: 'Poison pill',
        payload: { markdown: 'Poison pill', actions: [] },
      });

      // Attempts 1..4: pending with exponential backoff (2s, 4s, 8s, 16s)
      const expectedDelays = [2_000, 4_000, 8_000, 16_000];
      for (let i = 0; i < expectedDelays.length; i += 1) {
        const before = Date.now();
        const res = alwaysOn.failOutboxMessage(poison.id, `err-${i + 1}`, 2_000);
        expect(res).toEqual({ status: 'pending', attemptCount: i + 1 });
        const row = tx.db
          .prepare('SELECT status, attempt_count, deliver_after, last_error FROM outbox_messages WHERE id = ?')
          .get(poison.id) as { status: string; attempt_count: number; deliver_after: string; last_error: string };
        expect(row.status).toBe('pending');
        expect(row.attempt_count).toBe(i + 1);
        expect(row.last_error).toBe(`err-${i + 1}`);
        expect(Date.parse(row.deliver_after)).toBe(before + expectedDelays[i]!);
      }

      // Attempt 5 (reaches default max_attempts=5): transitions to dead_letter
      const dead = alwaysOn.failOutboxMessage(poison.id, 'fatal-5', 2_000);
      expect(dead).toEqual({ status: 'dead_letter', attemptCount: 5 });
      const deadRow = tx.db
        .prepare('SELECT status, attempt_count, last_error FROM outbox_messages WHERE id = ?')
        .get(poison.id) as { status: string; attempt_count: number; last_error: string };
      expect(deadRow).toEqual({ status: 'dead_letter', attempt_count: 5, last_error: 'fatal-5' });
      expect(alwaysOn.listPendingOutbox(20)).toHaveLength(0);

      // Poison-pill starvation test: 20 failing urgent messages + 1 healthy normal message
      for (let i = 0; i < 20; i += 1) {
        alwaysOn.enqueueOutbox({
          targetChannel: 'telegram',
          priority: 'urgent',
          kind: 'delivery_card',
          taskId: null,
          runId: null,
          timelineEventId: null,
          dedupeKey: `bad-msg-${i}`,
          summaryText: `Bad ${i}`,
          payload: { markdown: `Bad ${i}`, actions: [] },
        });
      }
      const healthy = alwaysOn.enqueueOutbox({
        targetChannel: 'telegram',
        priority: 'normal',
        kind: 'delivery_card',
        taskId: null,
        runId: null,
        timelineEventId: null,
        dedupeKey: 'good-msg',
        summaryText: 'Healthy message',
        payload: { markdown: 'Healthy message', actions: [] },
      });

      const delivered: string[] = [];
      const runtime = new AlwaysOnRuntime(alwaysOn, {
        onInboxBatch: async () => undefined,
        onOutboxDeliver: async (msg) => {
          if (msg.summaryText.startsWith('Bad ')) {
            throw new Error('telegram 500');
          }
          delivered.push(msg.id);
          return { externalId: `ext-${msg.id}` };
        },
      });

      // Tick 1: first 20 failing urgent messages get pushed back via backoff (deliver_after > now)
      expect(await runtime.dispatchOutboxOnce()).toBe(0);
      // Tick 2: healthy message is now unblocked and delivered immediately
      expect(await runtime.dispatchOutboxOnce()).toBe(1);
      expect(delivered).toEqual([healthy.id]);
    } finally {
      tx.close();
    }
  });

  it('acks and fails inbox events individually in drainInboxOnce without rolling back succeeded siblings', async () => {
    const { tx, alwaysOn } = createFixture();
    try {
      const e1 = alwaysOn.enqueueInbox({
        sourceChannel: 'telegram',
        eventType: 'user_message',
        batchKey: 'chat:1',
        dedupeKey: 'msg-1',
        payload: { kind: 'user_message', text: 'ok-1', mode: 'auto', attachments: [] },
      });
      const e2 = alwaysOn.enqueueInbox({
        sourceChannel: 'telegram',
        eventType: 'user_message',
        batchKey: 'chat:1',
        dedupeKey: 'msg-2',
        payload: { kind: 'user_message', text: 'boom-2', mode: 'auto', attachments: [] },
      });
      const e3 = alwaysOn.enqueueInbox({
        sourceChannel: 'telegram',
        eventType: 'user_message',
        batchKey: 'chat:1',
        dedupeKey: 'msg-3',
        payload: { kind: 'user_message', text: 'ok-3', mode: 'auto', attachments: [] },
      });

      const seen: string[] = [];
      let shouldFailSecond = true;
      const runtime = new AlwaysOnRuntime(alwaysOn, {
        onInboxBatch: async (batch) => {
          for (const ev of batch) {
            if (ev.payload.kind === 'user_message') {
              seen.push(ev.payload.text);
              if (ev.payload.text === 'boom-2' && shouldFailSecond) {
                throw new Error('transient handler error');
              }
            }
          }
        },
        onOutboxDeliver: async () => ({}),
      });

      const processed = await runtime.drainInboxOnce();
      expect(processed).toBe(2);
      expect(seen).toEqual(['ok-1', 'boom-2', 'ok-3']);

      const statusOf = (id: string) =>
        tx.db.prepare('SELECT status, last_error FROM event_inbox WHERE id = ?').get(id) as {
          status: string;
          last_error: string | null;
        };

      expect(statusOf(e1.id).status).toBe('done');
      expect(statusOf(e3.id).status).toBe('done');
      expect(statusOf(e2.id)).toEqual({ status: 'failed', last_error: 'transient handler error' });

      // Make e2 immediately eligible for retry and confirm only e2 is replayed
      tx.db.prepare('UPDATE event_inbox SET available_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', e2.id);
      shouldFailSecond = false;
      seen.length = 0;
      expect(await runtime.drainInboxOnce()).toBe(1);
      expect(seen).toEqual(['boom-2']);
      expect(statusOf(e2.id).status).toBe('done');
    } finally {
      tx.close();
    }
  });

  it('uses idx_schedules_due for listDueSchedules and idx_events_pending_followup for listPendingFollowUpRows', () => {
    const { tx, ops, tasks } = createFixture();
    try {
      expect(tx.currentSchemaVersion()).toBe(12);

      // Verify timezone-offset normalization on schedule creation
      const created = ops.createSchedule({
        id: 'sched-offset',
        kind: 'reminder',
        title: 'Offset test',
        cronOrRunAt: '2026-04-01T09:00:00-05:00',
        nextRunAt: '2026-04-01T09:00:00-05:00',
        dispatchMode: 'auto',
      });
      expect(ops.listSchedules().find((s) => s.id === created.id)?.nextRunAt).toBe('2026-04-01T14:00:00.000Z');
      expect(ops.listDueSchedules('2026-04-01T13:59:59.000Z')).toHaveLength(0);
      expect(ops.listDueSchedules('2026-04-01T14:00:00.000Z').map((s) => s.id)).toEqual(['sched-offset']);

      // EXPLAIN QUERY PLAN for listDueSchedules
      const schedulePlan = tx.db
        .prepare(`
          EXPLAIN QUERY PLAN
          SELECT * FROM schedules
          WHERE enabled = 1 AND dispatch_mode != 'off' AND next_run_at <= ?
          UNION ALL
          SELECT * FROM schedules
          WHERE enabled = 1 AND dispatch_mode != 'off'
            AND next_run_at > '2099-12-31T23:59:59.999Z'
            AND next_run_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
          ORDER BY next_run_at ASC LIMIT 20
        `)
        .all('2026-04-01T14:00:00.000Z') as Array<{ detail: string }>;
      const schedulePlanText = schedulePlan.map((r) => r.detail).join('\n');
      expect(schedulePlanText).toContain('USING INDEX idx_schedules_due (enabled=? AND next_run_at<?)');
      expect(schedulePlanText).not.toContain('SCAN schedules');

      // Seed task + run + timeline_events and verify listPendingFollowUpRows & its query plan
      const now = '2026-04-01T14:00:00.000Z';
      tasks.insertTask({
        id: 'task-fup',
        projectId: null,
        title: 'Follow-up index test',
        intent: 'test',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'general',
        executorId: 'mock',
        status: 'running',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: null,
        createdAt: now,
        updatedAt: now,
      });
      tasks.insertRun({
        id: 'run-1',
        taskId: 'task-fup',
        executorId: 'mock',
        executionMode: 'standard',
        status: 'running',
        pgid: null,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: now,
        finishedAt: null,
        createdAt: now,
      });
      tasks.insertTimelineEvent({
        id: 'ev-queued',
        taskId: 'task-fup',
        runId: null,
        sourceChannel: 'web',
        externalMessageId: null,
        kind: 'user_message',
        content: 'follow up 1',
        steerConsumedByRunId: null,
        metadata: { followUpStatus: 'queued' },
        createdAt: '2026-04-01T14:01:00.000Z',
      });
      tasks.insertTimelineEvent({
        id: 'ev-consumed',
        taskId: 'task-fup',
        runId: null,
        sourceChannel: 'web',
        externalMessageId: null,
        kind: 'user_message',
        content: 'already consumed',
        steerConsumedByRunId: 'run-1',
        metadata: { followUpStatus: 'queued' },
        createdAt: '2026-04-01T14:02:00.000Z',
      });

      const pending = listPendingFollowUpRows(tx, 'task-fup');
      expect(pending.map((e) => e.id)).toEqual(['ev-queued']);

      const followUpPlan = tx.db
        .prepare(`
          EXPLAIN QUERY PLAN
          SELECT * FROM timeline_events
          WHERE task_id = ? AND kind = 'user_message' AND steer_consumed_by_run_id IS NULL
          ORDER BY created_at ASC
        `)
        .all('task-fup') as Array<{ detail: string }>;
      const followUpPlanText = followUpPlan.map((r) => r.detail).join('\n');
      expect(followUpPlanText).toContain('USING INDEX idx_events_pending_followup');
      expect(followUpPlanText).not.toContain('SCAN timeline_events');
    } finally {
      tx.close();
    }
  });
});
