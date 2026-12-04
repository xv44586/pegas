import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OutboxMessageRecord, Task, TaskLivenessSnapshot } from '../packages/contracts/src/index.js';
import { tryHandleInboxRoutes } from '../server/src/api/routes-inbox.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';
import { buildInboxModel, filterInboxThreads } from '../web/src/components/studio/inbox-model.js';

const dirs: string[] = [];
function makeDb(): { tx: TransactionManager; alwaysOn: AlwaysOnRepository } {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-ui11-inbox-'));
  dirs.push(dir);
  const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
  return { tx, alwaysOn: new AlwaysOnRepository(tx) };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('UI-11 Unified Async Inbox (Migration 009 + HTTP API + Aggregation Model)', () => {
  it('supports GET /v1/inbox and POST /v1/inbox/state (read/unread/archive/unarchive/read_all) against SQLite', async () => {
    const { tx, alwaysOn } = makeDb();
    const tasks = new TaskRepository(tx);
    const now = new Date().toISOString();
    tasks.insertTask({
      id: 'task-a',
      projectId: null,
      title: '排查图片输入',
      intent: '排查图片输入',
      clarifiedGoal: '排查图片输入',
      workspaceMode: { kind: 'none' },
      workerProfile: 'general',
      executionMode: 'standard',
      executorId: 'claude-code',
      status: 'completed',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: null,
      createdAt: now,
      updatedAt: now,
    });
    const sse = new SseHub();

    const first = alwaysOn.enqueueOutbox({
      targetChannel: 'all',
      priority: 'urgent',
      kind: 'system_alert',
      taskId: 'task-a',
      runId: null,
      timelineEventId: null,
      dedupeKey: 'alert-a-1',
      summaryText: '⚠ 任务疑似卡死 (排查图片输入)',
      payload: { title: '排查图片输入', markdown: '**背景**：已静默 05:23', actions: [] },
    });
    const second = alwaysOn.enqueueOutbox({
      targetChannel: 'all',
      priority: 'normal',
      kind: 'delivery_card',
      taskId: 'task-a',
      runId: null,
      timelineEventId: null,
      dedupeKey: 'deliv-a-1',
      summaryText: '已完成排查图片输入',
      payload: { title: '排查图片输入', markdown: '已完成修复。', actions: [] },
    });
    const silent = alwaysOn.enqueueOutbox({
      targetChannel: 'all',
      priority: 'silent',
      kind: 'followup_nudge',
      taskId: null,
      runId: null,
      timelineEventId: null,
      dedupeKey: 'silent-1',
      summaryText: '静默记录',
      payload: { markdown: 'silent', actions: [] },
    });
    expect(silent.inserted).toBe(true);

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const handled = await tryHandleInboxRoutes(req, res, url, {
        alwaysOn,
        sse,
        readJson: async (r) => {
          const chunks: Buffer[] = [];
          for await (const c of r) chunks.push(Buffer.from(c));
          return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        },
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      const r1 = await fetch(`${base}/v1/inbox`);
      expect(r1.status).toBe(200);
      const body1 = (await r1.json()) as { items: OutboxMessageRecord[]; unreadCount: number };
      expect(body1.items).toHaveLength(2); // silent suppressed message excluded
      expect(body1.unreadCount).toBe(2);
      expect(body1.items.every((m) => m.readAt === null && m.archivedAt === null)).toBe(true);

      // Mark first read (and verify idempotent re-read reports updated=0)
      const r2 = await fetch(`${base}/v1/inbox/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'read', ids: [first.id] }),
      });
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ ok: true, updated: 1, unreadCount: 1 });

      const r2Repeat = await fetch(`${base}/v1/inbox/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'read', ids: [first.id] }),
      });
      expect(r2Repeat.status).toBe(200);
      expect(await r2Repeat.json()).toMatchObject({ ok: true, updated: 0, unreadCount: 1 });

      // Archive second
      const r3 = await fetch(`${base}/v1/inbox/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'archive', ids: [second.id] }),
      });
      expect(r3.status).toBe(200);
      expect(await r3.json()).toMatchObject({ ok: true, updated: 1, unreadCount: 0 });

      // Unarchive immediately restores unread state (clears both archived_at and read_at)
      const r4 = await fetch(`${base}/v1/inbox/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'unarchive', ids: [second.id] }),
      });
      expect(r4.status).toBe(200);
      expect(await r4.json()).toMatchObject({ ok: true, updated: 1, unreadCount: 1 });

      // Mark first unread as well
      const r5 = await fetch(`${base}/v1/inbox/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'unread', ids: [first.id] }),
      });
      expect(r5.status).toBe(200);
      expect(await r5.json()).toMatchObject({ ok: true, updated: 1, unreadCount: 2 });

      // Archive second again, then verify unread-first ordering keeps older unread ahead of archived items under small limit
      await fetch(`${base}/v1/inbox/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'archive', ids: [second.id] }),
      });
      const rLimit = await fetch(`${base}/v1/inbox?limit=1`);
      const bodyLimit = (await rLimit.json()) as { items: OutboxMessageRecord[]; unreadCount: number };
      expect(bodyLimit.unreadCount).toBe(1);
      expect(bodyLimit.items).toHaveLength(1);
      expect(bodyLimit.items[0]?.id).toBe(first.id);

      // Mark all read
      const r6 = await fetch(`${base}/v1/inbox/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'read_all' }),
      });
      expect(r6.status).toBe(200);
      expect(await r6.json()).toMatchObject({ ok: true, updated: 1, unreadCount: 0 });

      // Oversized ids batch (>500) returns 400
      const rTooMany = await fetch(`${base}/v1/inbox/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'read', ids: Array.from({ length: 501 }, (_, i) => `id-${i}`) }),
      });
      expect(rTooMany.status).toBe(400);

      // Invalid action returns 400
      const rBad = await fetch(`${base}/v1/inbox/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'invalid' }),
      });
      expect(rBad.status).toBe(400);
    } finally {
      server.close();
      tx.close();
    }
  });

  it('aggregates outbox messages by taskId, splits action/unread/archive, and filters archive threads', () => {
    const taskRunning: Task = {
      id: 'task-run',
      projectId: null,
      title: '长耗时分析',
      intent: '分析',
      clarifiedGoal: '分析',
      workspaceMode: { kind: 'none' },
      workerProfile: 'general',
      executionMode: 'standard',
      executorId: 'claude-code',
      status: 'running',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: 'run-1',
      createdAt: '2026-12-02T01:00:00.000Z',
      updatedAt: '2026-12-02T01:05:00.000Z',
    };
    const taskDone: Task = {
      ...taskRunning,
      id: 'task-done',
      title: '排查图片输入',
      status: 'completed',
    };

    const taskWaiting: Task = {
      ...taskRunning,
      id: 'task-waiting',
      title: '等待测试授权',
      status: 'waiting_approval',
      activeRunId: 'run-waiting',
    };

    const liveness: Record<string, TaskLivenessSnapshot> = {
      'task-run': {
        taskId: 'task-run',
        runId: 'run-1',
        taskTitle: '长耗时分析',
        executorId: 'claude-code',
        health: 'stalled',
        elapsedSec: 400,
        lastActivityAgoSec: 320,
        currentPhase: 'wait_agent',
        tailPreview: '',
        lastCheckedAt: '2026-12-02T01:10:00.000Z',
        processAlive: true,
        leaseExpired: false,
        reportMode: 'escalate_stalled',
        watchdogNote: '疑似卡死：已静默 05:20',
      },
    };

    const outboxItems: OutboxMessageRecord[] = [
      {
        id: 'out-1',
        targetChannel: 'all',
        priority: 'urgent',
        kind: 'system_alert',
        taskId: 'task-done',
        runId: 'run-1',
        timelineEventId: null,
        dedupeKey: null,
        summaryText: '⚠ 曾疑似卡死',
        payload: { markdown: '卡死', actions: [] },
        status: 'sent',
        suppressReason: null,
        deliverAfter: '2026-12-02T01:02:00.000Z',
        attemptCount: 0,
        maxAttempts: 5,
        externalMessageId: null,
        lastError: null,
        createdAt: '2026-12-02T01:02:00.000Z',
        sentAt: '2026-12-02T01:02:01.000Z',
        readAt: null,
        archivedAt: null,
      },
      {
        id: 'out-2',
        targetChannel: 'all',
        priority: 'normal',
        kind: 'delivery_card',
        taskId: 'task-done',
        runId: 'run-1',
        timelineEventId: null,
        dedupeKey: null,
        summaryText: '已完成交付',
        payload: { markdown: '已完成交付', actions: [] },
        status: 'sent',
        suppressReason: null,
        deliverAfter: '2026-12-02T01:06:00.000Z',
        attemptCount: 0,
        maxAttempts: 5,
        externalMessageId: null,
        lastError: null,
        createdAt: '2026-12-02T01:06:00.000Z',
        sentAt: '2026-12-02T01:06:01.000Z',
        readAt: null,
        archivedAt: null,
      },
      {
        id: 'out-3',
        targetChannel: 'telegram',
        priority: 'normal',
        kind: 'briefing_digest',
        taskId: null,
        runId: null,
        timelineEventId: null,
        dedupeKey: null,
        summaryText: 'Pegas 每日简报 (2026-12-01)',
        payload: { markdown: '简报', actions: [] },
        status: 'sent',
        suppressReason: null,
        deliverAfter: '2026-12-01T09:00:00.000Z',
        attemptCount: 0,
        maxAttempts: 5,
        externalMessageId: null,
        lastError: null,
        createdAt: '2026-12-01T09:00:00.000Z',
        sentAt: '2026-12-01T09:00:01.000Z',
        readAt: '2026-12-01T09:05:00.000Z',
        archivedAt: null,
      },
    ];

    const model = buildInboxModel({
      approvals: [
        {
          id: 'apr-1',
          taskId: taskWaiting.id,
          actionKind: 'shell',
          summary: '允许执行命令',
          payloadPreview: 'rm -rf dist',
          createdAt: '2026-12-02T01:11:00.000Z',
        },
      ],
      tasks: [taskRunning, taskDone, taskWaiting],
      livenessByTask: liveness,
      outboxItems,
    });

    expect(model.actionCount).toBe(2);
    expect(model.actionItems.map((item) => item.kind).sort()).toEqual(['approval', 'stalled']);
    expect(model.unreadCount).toBe(1); // out-1 and out-2 collapsed into one task-done thread
    expect(model.badgeCount).toBe(3);

    const doneThread = model.unreadThreads[0]!;
    expect(doneThread.messages).toHaveLength(2);
    expect(doneThread.latest.id).toBe('out-2');
    expect(doneThread.alertCount).toBe(1);

    expect(model.archiveThreads).toHaveLength(1);
    expect(filterInboxThreads(model.archiveThreads, 'briefing', '简报')).toHaveLength(1);
    expect(filterInboxThreads(model.archiveThreads, 'alert', '')).toHaveLength(0);
    // Delivery thread with prior system_alert is still discoverable under 'alert' filter.
    expect(filterInboxThreads([doneThread], 'alert', '')).toHaveLength(1);
  });
});
