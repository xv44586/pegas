import { describe, expect, it } from 'vitest';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { buildConversationFeed } from '../web/src/components/studio/conversation-feed.js';

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'title' | 'status'>): Task {
  const now = '2026-12-02T00:00:00.000Z';
  return {
    projectId: 'proj-1',
    intent: overrides.title,
    clarifiedGoal: overrides.title,
    workspaceMode: { kind: 'none' },
    workerProfile: 'coding',
    executionMode: 'standard',
    executorId: 'dsh',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<TimelineEvent> & Pick<TimelineEvent, 'id' | 'kind' | 'createdAt'>): TimelineEvent {
  return {
    taskId: null,
    runId: null,
    sourceChannel: 'web',
    externalMessageId: null,
    content: '',
    steerConsumedByRunId: null,
    metadata: {},
    ...overrides,
  };
}

describe('buildConversationFeed card consolidation', () => {
  it('collapses historical run_started and budget_progress into a single DeliveryVersionCard after reruns', () => {
    const task = makeTask({
      id: 'task-1',
      title: '排查 pegas 图片输入',
      status: 'completed',
      reopenedCount: 1,
      activeRunId: 'run-2',
    });
    const timeline: TimelineEvent[] = [
      makeEvent({ id: 'u1', taskId: 'task-1', kind: 'user_message', content: '排查图片输入', createdAt: '2026-12-02T00:01:00Z' }),
      makeEvent({ id: 'rs-1', taskId: 'task-1', runId: 'run-1', kind: 'run_started', content: 'Worker 已启动', createdAt: '2026-12-02T00:01:01Z' }),
      makeEvent({ id: 'd-1', taskId: 'task-1', runId: 'run-1', kind: 'delivery_card', content: '第一轮交付', createdAt: '2026-12-02T00:02:00Z' }),
      makeEvent({ id: 'rs-2', taskId: 'task-1', runId: 'run-2', kind: 'run_started', content: 'Worker 已启动', createdAt: '2026-12-02T00:03:00Z' }),
      makeEvent({ id: 'bp-2', taskId: 'task-1', runId: 'run-2', kind: 'budget_progress', content: '阶段进展汇报内容', createdAt: '2026-12-02T00:03:30Z' }),
      makeEvent({ id: 'd-2', taskId: 'task-1', runId: 'run-2', kind: 'delivery_card', content: '第二轮交付', createdAt: '2026-12-02T00:04:00Z' }),
    ];

    const model = buildConversationFeed(timeline, [task]);
    const kinds = model.feed.map((item) => (item.kind === 'event' ? item.ev.kind : 'task'));
    // Only user_message + 1 consolidated delivery_card remain; no stacked run_started or floating budget_progress
    expect(kinds).toEqual(['user_message', 'delivery_card']);
    expect(model.deliveriesByTask.get('task-1')?.map((e) => e.id)).toEqual(['d-1', 'd-2']);
    expect(model.progressByTask.get('task-1')?.map((e) => e.id)).toEqual(['bp-2']);
  });

  it('keeps parallel running tasks isolated and binds each budget_progress to its own task card', () => {
    const taskA = makeTask({ id: 'task-a', title: '任务 A', status: 'running', activeRunId: 'run-a1' });
    const taskB = makeTask({ id: 'task-b', title: '任务 B', status: 'running', activeRunId: 'run-b1' });
    const timeline: TimelineEvent[] = [
      makeEvent({ id: 'rs-a', taskId: 'task-a', runId: 'run-a1', kind: 'run_started', content: 'Worker 已启动', createdAt: '2026-12-02T00:01:00Z' }),
      makeEvent({ id: 'rs-b', taskId: 'task-b', runId: 'run-b1', kind: 'run_started', content: 'Worker 已启动', createdAt: '2026-12-02T00:01:05Z' }),
      makeEvent({ id: 'bp-a', taskId: 'task-a', runId: 'run-a1', kind: 'budget_progress', content: 'A 进度', createdAt: '2026-12-02T00:02:00Z' }),
      makeEvent({ id: 'bp-b', taskId: 'task-b', runId: 'run-b1', kind: 'budget_progress', content: 'B 进度', createdAt: '2026-12-02T00:02:10Z' }),
    ];

    const model = buildConversationFeed(timeline, [taskA, taskB]);
    expect(model.feed).toHaveLength(2);
    expect(model.feed.every((item) => item.kind === 'event' && item.ev.kind === 'run_started')).toBe(true);
    expect(model.progressByTask.get('task-a')?.[0]?.content).toBe('A 进度');
    expect(model.progressByTask.get('task-b')?.[0]?.content).toBe('B 进度');
  });

  it('retains active failure card for recovery and clears stale failures once a later rerun delivers', () => {
    const failedTask = makeTask({ id: 'task-f', title: '失败任务', status: 'failed', activeRunId: 'run-f1' });
    const failedFeed = buildConversationFeed(
      [
        makeEvent({ id: 'rs-f1', taskId: 'task-f', runId: 'run-f1', kind: 'run_started', createdAt: '2026-12-02T00:01:00Z' }),
        makeEvent({ id: 'rf-f1', taskId: 'task-f', runId: 'run-f1', kind: 'run_failed', content: 'boom', createdAt: '2026-12-02T00:01:30Z' }),
      ],
      [failedTask],
    );
    expect(failedFeed.feed.map((i) => (i.kind === 'event' ? i.ev.kind : 'task'))).toEqual(['run_failed']);

    const recoveredTask = { ...failedTask, status: 'completed' as const, activeRunId: 'run-f2' };
    const recoveredFeed = buildConversationFeed(
      [
        makeEvent({ id: 'rs-f1', taskId: 'task-f', runId: 'run-f1', kind: 'run_started', createdAt: '2026-12-02T00:01:00Z' }),
        makeEvent({ id: 'rf-f1', taskId: 'task-f', runId: 'run-f1', kind: 'run_failed', content: 'boom', createdAt: '2026-12-02T00:01:30Z' }),
        makeEvent({ id: 'rs-f2', taskId: 'task-f', runId: 'run-f2', kind: 'run_started', createdAt: '2026-12-02T00:02:00Z' }),
        makeEvent({ id: 'd-f2', taskId: 'task-f', runId: 'run-f2', kind: 'delivery_card', content: '修好了', createdAt: '2026-12-02T00:03:00Z' }),
      ],
      [recoveredTask],
    );
    expect(recoveredFeed.feed.map((i) => (i.kind === 'event' ? i.ev.kind : 'task'))).toEqual(['delivery_card']);
  });
});
