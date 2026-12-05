import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { TelegramBotChannel } from '../server/src/channels/telegram/bot.js';
import { AlwaysOnRuntime } from '../server/src/domain/always-on-runtime.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { InboxMessageRuns } from '../server/src/scheduler/inbox-message-runs.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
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
  vi.unstubAllEnvs();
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

  it('keeps cancelled outbox entries suppressed after an in-flight failure and skips cancelled siblings', async () => {
    const { tx, alwaysOn } = createFixture();
    const enqueue = (dedupeKey: string, priority: 'urgent' | 'normal') => alwaysOn.enqueueOutbox({
      targetChannel: 'telegram', priority, kind: 'system_alert', taskId: null, runId: null, timelineEventId: null,
      dedupeKey, summaryText: dedupeKey, payload: { markdown: dedupeKey, actions: [] },
    });
    const first = enqueue('in-flight', 'urgent');
    const second = enqueue('queued', 'normal');
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<never>();
    const deliver = vi.fn(async () => {
      started.resolve();
      return result.promise;
    });
    const runtime = new AlwaysOnRuntime(alwaysOn, { onInboxBatch: async () => undefined, onOutboxDeliver: deliver });
    try {
      const dispatch = runtime.dispatchOutboxOnce();
      await started.promise;
      expect(alwaysOn.cancelOutboxMessage(first.id)).toBe(true);
      expect(alwaysOn.cancelOutboxMessage(second.id)).toBe(true);
      result.reject(new Error('transport failed'));
      expect(await dispatch).toBe(0);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(tx.db.prepare('SELECT status, attempt_count FROM outbox_messages ORDER BY id').all())
        .toEqual(Array(2).fill({ status: 'suppressed', attempt_count: 0 }));
      expect(await runtime.dispatchOutboxOnce()).toBe(0);
    } finally {
      tx.close();
    }
  });

  it('backs off on real Telegram response errors and persists a receipt only after confirmed delivery', async () => {
    const { dir, tx, alwaysOn, ops } = createFixture();
    for (const key of ['PEGAS_TELEGRAM_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
      vi.stubEnv(key, '');
    }
    const responses = [
      { status: 429, body: { ok: false, description: 'server-supplied private text' } },
      { status: 200, body: { ok: false, description: 'server-supplied private text' } },
      { status: 200, body: { ok: true, result: { message_id: 42 } } },
    ];
    const server = createServer((req, res) => {
      req.resume();
      const next = responses.shift()!;
      res.writeHead(next.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(next.body));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const telegram = new TelegramBotChannel('test-channel', 1, ops, dir, null, { apiBaseUrl: `http://127.0.0.1:${port}` });
    const item = alwaysOn.enqueueOutbox({
      targetChannel: 'telegram', priority: 'normal', kind: 'system_alert', taskId: null, runId: null, timelineEventId: null,
      summaryText: 'Fixture delivery', payload: { markdown: 'Fixture delivery', actions: [] },
    });
    const runtime = new AlwaysOnRuntime(alwaysOn, {
      onInboxBatch: async () => undefined,
      onOutboxDeliver: async (message) => ({ externalId: String(await telegram.sendText(message.summaryText)) }),
    });
    const read = () => tx.db.prepare('SELECT status, attempt_count, last_error, external_message_id FROM outbox_messages WHERE id = ?').get(item.id);
    try {
      for (const attempt of [1, 2]) {
        expect(await runtime.dispatchOutboxOnce()).toBe(0);
        expect(read()).toMatchObject({ status: 'pending', attempt_count: attempt, external_message_id: null });
        expect(read()?.last_error).toBe(`Telegram rejected the message (HTTP ${attempt === 1 ? 429 : 200}).`);
        tx.db.prepare('UPDATE outbox_messages SET deliver_after = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', item.id);
      }
      expect(await runtime.dispatchOutboxOnce()).toBe(1);
      expect(read()).toMatchObject({ status: 'sent', attempt_count: 2, external_message_id: '42' });
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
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

  it('restores a durable inbox Run and acknowledges the old claim without creating another Run', async () => {
    const { dir, tx, alwaysOn, tasks, ops } = createFixture();
    const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: 'restart-fixture' });
    const modelName = 'gpt-4o-mini';
    let requests = 0;
    const gateway = createServer((req, res) => {
      req.resume();
      requests += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = [
        { delta: { role: 'assistant', content: 'Recovered the original inbox task.' }, finish_reason: null },
        { delta: {}, finish_reason: 'stop' },
      ];
      for (const choice of chunks) {
        res.write(`data: ${JSON.stringify({ id: 'inbox-recovery', object: 'chat.completion.chunk',
          created: 1, model: modelName, choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    }).listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const port = (gateway.address() as { port: number }).port;
    alwaysOn.enqueueInbox({
      sourceChannel: 'web', eventType: 'user_message', batchKey: 'restart-fixture', dedupeKey: 'restart-fixture',
      payload: { kind: 'user_message', text: 'Durable input', mode: 'task', attachments: [] },
    });
    const launch = vi.fn(async () => { throw new Error('interrupted before launch'); });
    const dispatcher = new InboxMessageRuns(ops, tasks, { startRun: launch }, new SseHub(), () => 'pi');
    const [claimed] = alwaysOn.claimInboxBatch('previous-instance', 0);
    try {
      await expect(dispatcher.dispatch(claimed!)).rejects.toThrow('interrupted before launch');
      const [queued] = tasks.listZombieRuns();
      expect(queued?.status).toBe('queued');
      expect(tasks.getTask(queued!.taskId!)?.activeRunId).toBe(queued!.id);

      const env = {
        ...process.env, PEGAS_HOME: config.homeDir, PEGAS_API_TOKEN: config.apiToken, PEGAS_HOST: '127.0.0.1', PEGAS_PORT: '0',
        PEGAS_TELEGRAM_BOT_TOKEN: '', PEGAS_TELEGRAM_ALLOWED_USER_ID: '',
        PEGAS_V3_PI_BIN: process.env.PEGAS_TEST_REAL_PI ?? process.env.PEGAS_V3_PI_BIN ?? 'pi',
        PEGAS_LLM_BASE_URL: `http://127.0.0.1:${port}/v1`, PEGAS_LLM_API_KEY: 'inbox-fixture', PEGAS_LLM_MODEL: modelName,
      };
      const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const exited = once(child, 'exit');
      let logs = '';
      child.stderr.on('data', (chunk) => { logs += String(chunk); });
      child.stdout.on('data', (chunk) => { logs += String(chunk); });
      try {
        await vi.waitFor(() => {
          expect(child.exitCode, logs).toBeNull();
          expect(tasks.getRun(queued!.id)).toMatchObject({ status: 'succeeded' });
          expect(tasks.getTask(queued!.taskId!)).toMatchObject({ status: 'completed' });
          expect(tx.db.prepare('SELECT status FROM event_inbox WHERE id = ?').get(claimed!.id)).toMatchObject({ status: 'done' });
        }, { timeout: 8000 });
        expect(tasks.listRunsByTask(queued!.taskId!)).toHaveLength(1);
        expect(tasks.listTaskEventsPage(queued!.taskId!, 10).events.filter((ev) => ev.kind === 'user_message')).toHaveLength(1);
        expect(requests).toBe(1);
      } finally {
        child.kill('SIGTERM');
        expect(await exited).toEqual([0, null]);
      }
    } finally {
      gateway.closeAllConnections();
      await new Promise<void>((done) => gateway.close(() => done()));
      tx.close();
    }
  }, 12_000);

  it('records synchronously routed chat directly as a processed inbox receipt', async () => {
    const { dir, tx, alwaysOn, tasks, ops } = createFixture();
    const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: 'routing-fixture' });
    const { server } = createApiServer({
      config, tx, alwaysOn, tasks, ops, projects: new ProjectRepository(tx),
      executors: new ExecutorRegistry(), sse: new SseHub(),
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as { port: number }).port;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST',
        headers: { authorization: 'Bearer routing-fixture', 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'A local chat message', mode: 'chat', dedupeKey: 'routed-receipt' }),
      });
      expect(response.ok).toBe(true);
      expect(await response.json()).toMatchObject({ route: 'chat' });
      expect(tx.db.prepare('SELECT status, processed_at FROM event_inbox WHERE dedupe_key = ?').get('routed-receipt'))
        .toMatchObject({ status: 'done', processed_at: expect.any(String) });
      expect(alwaysOn.claimInboxBatch('scheduler')).toEqual([]);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      tx.close();
    }
  });

  it('uses idx_schedules_due_instant for listDueSchedules and idx_events_pending_followup for listPendingFollowUpRows', () => {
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

      const prepare = vi.spyOn(tx.db, 'prepare');
      ops.listDueSchedules('2026-04-01T14:00:00.000Z');
      const scheduleSql = prepare.mock.calls[0]![0];
      prepare.mockRestore();
      const schedulePlan = tx.db
        .prepare(`EXPLAIN QUERY PLAN ${scheduleSql}`)
        .all('2026-04-01T14:00:00.000Z') as Array<{ detail: string }>;
      const schedulePlanText = schedulePlan.map((r) => r.detail).join('\n');
      expect(schedulePlanText).toContain('USING INDEX idx_schedules_due_instant (enabled=? AND <expr><?)');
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
