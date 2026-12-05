import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { OutboxMessageRecord, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import type { PendingApprovalItem } from '../web/src/api/client.js';
import { buildInboxModel } from '../web/src/components/studio/inbox-model.js';
import { InboxDetailPane } from '../web/src/components/studio/InboxDetailPane.js';
import { RunHistoryCard } from '../web/src/components/studio/ConversationRunCards.js';
import { countTasksByTab, filterTasksByTab } from '../web/src/components/studio/task-filter.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');

function makeTask(id: string, status: Task['status'], overrides: Partial<Task> = {}): Task {
  return {
    id,
    projectId: null,
    title: `Task ${id}`,
    intent: `Intent ${id}`,
    clarifiedGoal: null,
    workspaceMode: { kind: 'none' },
    workerProfile: 'general',
    executionMode: 'standard',
    executorId: 'pi',
    status,
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:05:00.000Z',
    ...overrides,
  };
}

function makeSnap(taskId: string, health: TaskLivenessSnapshot['health']): TaskLivenessSnapshot {
  return {
    taskId,
    runId: `run-${taskId}`,
    health,
    currentPhase: 'testing',
    elapsedSec: 120,
    lastActivityAgoSec: 90,
    processAlive: true,
    lastCheckedAt: '2026-12-01T10:10:00.000Z',
  };
}

function makeOutbox(
  id: string,
  taskId: string,
  readAt: string | null,
  createdAt: string,
  archivedAt: string | null = null,
): OutboxMessageRecord {
  return {
    id,
    channel: 'web',
    targetId: 'web',
    kind: 'delivery_card',
    taskId,
    runId: `run-${id}`,
    priority: 'normal',
    dedupeKey: `dedupe-${id}`,
    summaryText: `Delivery ${id}`,
    payload: { title: `Task ${taskId}` },
    status: 'sent',
    retryCount: 0,
    nextRetryAt: null,
    sentAt: createdAt,
    readAt,
    archivedAt,
    createdAt,
    updatedAt: createdAt,
  };
}

describe('V5 UI-16 Inbox & TasksPage status alignment', () => {
  it('keeps decide/running/review/done strictly mutually exclusive even with stalled and stale snapshots', () => {
    const tApproval = makeTask('a', 'waiting_approval');
    const tFailed = makeTask('f', 'failed');
    const tStalled = makeTask('s', 'running');
    const tDoneStale = makeTask('d', 'completed', { mergedAt: '2026-12-01T11:00:00.000Z' });
    const tReview = makeTask('r', 'completed', { mergedAt: null });
    const tRunning = makeTask('x', 'running');
    const tasks = [tApproval, tFailed, tStalled, tDoneStale, tReview, tRunning];
    const liveness: Record<string, TaskLivenessSnapshot> = {
      s: makeSnap('s', 'stalled'),
      // Stale stalled snapshot on a completed task must NOT pull it into decide
      d: makeSnap('d', 'stalled'),
    };
    const archived = new Set(['a']);

    const decide = filterTasksByTab(tasks, 'decide', liveness, archived);
    expect(decide.map((t) => t.id)).toEqual(['a', 'f', 's']);

    const running = filterTasksByTab(tasks, 'running', liveness, archived);
    expect(running.map((t) => t.id)).toEqual(['x']);

    const done = filterTasksByTab(tasks, 'done', liveness, archived);
    expect(done.map((t) => t.id)).toEqual(['d']);

    const counts = countTasksByTab(tasks, liveness, archived);
    expect(counts).toEqual({
      all: 6,
      decide: 3,
      running: 1,
      review: 1,
      done: 1,
      archived: 1,
    });
    expect(counts.decide + counts.running + counts.review + counts.done).toBe(counts.all);
  });

  it('dedupes approvals against failed/stalled, includes clarifying, and keeps Turn N+1 unread even after Turn N archived', () => {
    const tFailedWithApproval = makeTask('fa', 'failed');
    const tFailed = makeTask('f', 'failed');
    const tClarifying = makeTask('c', 'clarifying');
    const tB = makeTask('b', 'running');

    const approvals: PendingApprovalItem[] = [
      {
        id: 'appr-1',
        taskId: 'fa',
        actionKind: 'destructive_fs',
        summary: 'Need approval',
        payloadPreview: 'rm -rf tmp',
        createdAt: '2026-12-01T10:06:00.000Z',
      },
    ];

    // Turn 1 of task B was archived, then Turn 2 delivered unread
    const m1 = makeOutbox('m1', 'b', '2026-12-01T10:10:00.000Z', '2026-12-01T10:05:00.000Z', '2026-12-01T10:11:00.000Z');
    const m2 = makeOutbox('m2', 'b', null, '2026-12-01T10:20:00.000Z', null);

    const model = buildInboxModel({
      approvals,
      tasks: [tFailedWithApproval, tFailed, tClarifying, tB],
      livenessByTask: {},
      outboxItems: [m1, m2],
    });

    // fa only appears once (as approval), plus f (failed) and c (clarifying)
    expect(model.actionItems.map((i) => i.kind).sort()).toEqual(['approval', 'clarifying', 'failed']);
    expect(model.unreadThreads).toHaveLength(1);
    expect(model.unreadThreads[0]!.unreadIds).toEqual(['m2']);
    expect(model.unreadThreads[0]!.isArchived).toBe(false);
  });

  it('keeps each scheduled reminder addressable when its task has other reminders and a later delivery', () => {
    const task = makeTask('shared', 'completed');
    const text = '# 核对\n' + '保留经批准的提醒正文。'.repeat(22) + '请核对这行。';
    const first: OutboxMessageRecord = { ...makeOutbox('a', task.id, null, '2026-12-01T10:10:00.000Z'),
      kind: 'followup_nudge', dedupeKey: 'timer:reminder:a:2026-12-01T10:10:00.000Z', summaryText: text };
    const second = { ...first, id: 'b', dedupeKey: 'timer:reminder:b:2026-12-01T10:11:00.000Z',
      createdAt: '2026-12-01T10:11:00.000Z' };
    const delivery = makeOutbox('c', task.id, null, '2026-12-01T10:12:00.000Z');
    const model = buildInboxModel({ approvals: [], tasks: [task], livenessByTask: {}, outboxItems: [first, second, delivery] });
    expect(model.unreadThreads.map(thread => thread.latest.id)).toEqual(['c', 'b', 'a']);
    const selected = model.unreadThreads[2]!;
    expect(selected).toMatchObject({ taskId: task.id, latest: { summaryText: text }, messageIds: ['a'] });
    const html = renderToStaticMarkup(createElement(InboxDetailPane, { activeItem: selected, busy: false,
      formatTime: (value: string) => value, onThreadAction: () => {}, onOpenTask: () => {} }));
    expect(html).toContain(text);
  });

  it('keeps wait and retry actions without offering retired executors', () => {
    const task = makeTask('unresponsive', 'running', { activeRunId: 'run-unresponsive' });
    const model = buildInboxModel({ approvals: [], tasks: [task], livenessByTask: { [task.id]: makeSnap(task.id, 'stalled') }, outboxItems: [] });
    const item = model.actionItems.find((entry) => entry.kind === 'stalled');
    expect(item).toBeDefined();
    const inbox = renderToStaticMarkup(createElement(InboxDetailPane, { activeItem: item!, busy: false,
      formatTime: (value) => value, onThreadAction: () => {}, onOpenTask: () => {}, onRefresh: () => {} }));
    expect.soft(inbox).toContain('继续等待 5 分钟');
    expect.soft(inbox).toContain('中止并重跑');
    expect.soft(inbox).not.toContain('builtin 兜底');

    const failure = renderToStaticMarkup(createElement(RunHistoryCard, {
      task: { ...task, status: 'failed' }, routingV3: false, onOpenTask: () => {}, onRefresh: () => {},
      event: { id: 'failure', taskId: task.id, runId: task.activeRunId, sourceChannel: 'web', externalMessageId: null,
        steerConsumedByRunId: null, kind: 'run_failed', content: '测试中的失败信息', metadata: {}, createdAt: task.updatedAt },
    }));
    expect(failure).toContain('测试中的失败信息');
    expect(failure).toContain('重跑');
    expect(failure).not.toContain('改用 builtin');
  });
});
