import { describe, expect, it } from 'vitest';
import type { Task, TimelineEvent } from '@pegas/contracts';
import {
  buildConversationFeed,
  cleanTaskTitle,
  getFeedItemKey,
} from '../web/src/components/studio/conversation-feed.js';
import { deriveLiveSlotState } from '../web/src/components/studio/live-slot-state.js';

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

  it('attaches causal reply-to quote when another task intervenes between prompt and delivery', () => {
    const taskA = makeTask({ id: 'task-a', title: '排查图片输入 · 续 · 续 · 续', status: 'completed', activeRunId: 'run-a2' });
    const taskB = makeTask({ id: 'task-b', title: 'Mac 防休眠小工具', status: 'running', activeRunId: 'run-b1' });
    const timeline: TimelineEvent[] = [
      makeEvent({ id: 'u-a', taskId: 'task-a', kind: 'user_message', content: '再开个 subagent 做一下 code review', createdAt: '2026-12-02T00:01:00Z' }),
      makeEvent({ id: 'u-b', taskId: 'task-b', kind: 'user_message', content: '我想做个新项目：防休眠小工具', createdAt: '2026-12-02T00:01:10Z' }),
      makeEvent({ id: 'rs-b', taskId: 'task-b', runId: 'run-b1', kind: 'run_started', content: 'Worker 已启动', createdAt: '2026-12-02T00:01:12Z' }),
      makeEvent({ id: 'd-a', taskId: 'task-a', runId: 'run-a2', kind: 'delivery_card', content: 'Code Review 完成', createdAt: '2026-12-02T00:02:00Z' }),
    ];

    const model = buildConversationFeed(timeline, [taskA, taskB]);
    const taskBCard = model.feed.find((i) => i.kind === 'event' && i.ev.id === 'rs-b')!;
    const taskADelivery = model.feed.find((i) => i.kind === 'event' && i.ev.id === 'd-a')!;

    // Task B card sits directly after Task B prompt -> no redundant quote.
    expect(model.replyToByKey.get(getFeedItemKey(taskBCard))).toBeUndefined();

    // Task A delivery was interleaved by Task B -> explicit reply-to quote pointing to u-a with cleaned title.
    const ref = model.replyToByKey.get(getFeedItemKey(taskADelivery));
    expect(ref).toEqual({
      targetKey: 'user:u-a',
      targetKind: 'user',
      label: '回复你',
      preview: '再开个 subagent 做一下 code review',
      taskTitle: '排查图片输入 · 续',
    });
    expect(model.latestKeyByTask.get('task-a')).toBe('ev:d-a');
    expect(model.latestKeyByTask.get('task-b')).toBe('ev:rs-b');
  });

  it('chains multi-step updates on the same task and deduplicates repeated continuation suffixes', () => {
    expect(cleanTaskTitle('排查 pegas 图片输入 · 续 · 续 · 续 · 续')).toBe('排查 pegas 图片输入 · 续');
    expect(cleanTaskTitle('Mac 防休眠小工具')).toBe('Mac 防休眠小工具');

    const task = makeTask({ id: 'task-1', title: '排查图片输入', status: 'completed', activeRunId: 'run-1' });
    const timeline: TimelineEvent[] = [
      makeEvent({ id: 'u1', taskId: 'task-1', kind: 'user_message', content: '查一下授权入口', createdAt: '2026-12-02T00:01:00Z' }),
      makeEvent({ id: 'tc1', taskId: 'task-1', runId: 'run-1', kind: 'task_card', content: '巡检中：正在检索数据库', createdAt: '2026-12-02T00:02:00Z' }),
      makeEvent({ id: 'd1', taskId: 'task-1', runId: 'run-1', kind: 'delivery_card', content: '已完成定位', createdAt: '2026-12-02T00:03:00Z' }),
    ];

    const model = buildConversationFeed(timeline, [task]);
    const deliveryRef = model.replyToByKey.get('ev:d1');
    expect(deliveryRef?.targetKey).toBe('ev:tc1');
    expect(deliveryRef?.targetKind).toBe('task_update');
    expect(deliveryRef?.label).toBe('接续');
    expect(model.latestKeyByTask.get('task-1')).toBe('ev:d1');
  });

  it('keeps Round 1 delivery in place above a follow-up user turn when Round 2 starts or delivers', () => {
    const taskRunningR2 = makeTask({ id: 'task-1', title: '排查图片输入', status: 'running', activeRunId: 'run-2' });
    const timelineRunning: TimelineEvent[] = [
      makeEvent({ id: 'u1', taskId: 'task-1', kind: 'user_message', content: '做一次 code review', createdAt: '2026-12-02T00:01:00Z' }),
      makeEvent({ id: 'd1', taskId: 'task-1', runId: 'run-1', kind: 'delivery_card', content: '发现 1 个 P2', createdAt: '2026-12-02T00:02:00Z' }),
      makeEvent({ id: 'u2', taskId: 'task-1', kind: 'user_message', content: '把 P2 补上再 review', createdAt: '2026-12-02T00:03:00Z', metadata: { routedTo: 'continue_task' } }),
      makeEvent({ id: 'rs2', taskId: 'task-1', runId: 'run-2', kind: 'run_started', content: 'Worker 已启动', createdAt: '2026-12-02T00:03:05Z' }),
    ];

    const runningModel = buildConversationFeed(timelineRunning, [taskRunningR2]);
    expect(runningModel.feed.map((i) => (i.kind === 'event' ? i.ev.id : 'task'))).toEqual(['u1', 'd1', 'u2', 'rs2']);
    expect(runningModel.latestKeyByTask.get('task-1')).toBe('ev:rs2');
    expect(runningModel.roundInfoByEventId.get('d1')).toEqual({ index: 1, total: 1 });

    const taskDoneR2 = { ...taskRunningR2, status: 'completed' as const };
    const timelineDone = [
      ...timelineRunning,
      makeEvent({ id: 'd2', taskId: 'task-1', runId: 'run-2', kind: 'delivery_card', content: '已修复 P2 并复核通过', createdAt: '2026-12-02T00:04:00Z' }),
    ];
    const doneModel = buildConversationFeed(timelineDone, [taskDoneR2]);
    expect(doneModel.feed.map((i) => (i.kind === 'event' ? i.ev.id : 'task'))).toEqual(['u1', 'd1', 'u2', 'd2']);
    expect(doneModel.latestKeyByTask.get('task-1')).toBe('ev:d2');
    expect(doneModel.roundInfoByEventId.get('d1')).toEqual({ index: 1, total: 2 });
    expect(doneModel.roundInfoByEventId.get('d2')).toEqual({ index: 2, total: 2 });
  });
});

describe('deriveLiveSlotState 2-slot progressive lifecycle', () => {
  const baseTask = makeTask({ id: 'task-live', title: '授权入口排查', status: 'running', activeRunId: 'run-1' });

  it('transitions creating -> thinking -> narrative + thinking -> narrative + running tool in-place', () => {
    const creating = deriveLiveSlotState({
      task: { ...baseTask, status: 'queued' },
      started: false,
      tools: [],
      activity: [],
    });
    expect(creating).toMatchObject({ stage: 'creating', placeholder: '正在创建任务…', footerKind: 'none' });

    const thinking = deriveLiveSlotState({
      task: baseTask,
      started: true,
      tools: [],
      activity: [],
    });
    expect(thinking).toMatchObject({ stage: 'thinking', placeholder: '正在思考…', footerKind: 'none' });

    const narrativeThinking = deriveLiveSlotState({
      task: baseTask,
      started: true,
      tools: [],
      activity: [{ kind: 'note', id: 'n1', runId: 'run-1', text: '我先查 Pegas 里授权请求的界面入口和触发条件。' }],
    });
    expect(narrativeThinking).toMatchObject({
      stage: 'narrating',
      narrative: '我先查 Pegas 里授权请求的界面入口和触发条件。',
      footerKind: 'thinking',
      footerText: '正在思考',
    });

    const narrativeTool = deriveLiveSlotState({
      task: baseTask,
      started: true,
      tools: [],
      activity: [
        { kind: 'note', id: 'n1', runId: 'run-1', text: '我先查 Pegas 里授权请求的界面入口和触发条件。' },
        {
          kind: 'tool',
          id: 't1',
          runId: 'run-1',
          toolName: 'bash',
          category: 'terminal',
          argsPreview: 'sqlite3 -readonly ~/.pegas/pegas.sqlite "SELECT * FROM approvals"',
          status: 'running',
        },
      ],
    });
    expect(narrativeTool).toMatchObject({
      stage: 'narrating',
      narrative: '我先查 Pegas 里授权请求的界面入口和触发条件。',
      footerKind: 'tool',
      footerText: '正在运行 sqlite3 -readonly ~/.pegas/pegas.sqlite "SELECT * FROM approvals"',
      toolCount: 1,
    });

    // When a tool is already running without prior narrative, clear "正在思考…" immediately.
    const toolOnly = deriveLiveSlotState({
      task: baseTask,
      started: true,
      tools: [],
      activity: [
        {
          kind: 'tool',
          id: 't2',
          runId: 'run-1',
          toolName: 'bash',
          category: 'terminal',
          argsPreview: '{"command":"pnpm test"}',
          status: 'running',
        },
      ],
    });
    expect(toolOnly).toMatchObject({
      stage: 'tool_only',
      placeholder: '',
      footerKind: 'tool',
      footerText: '正在运行 bash · {"command":"pnpm test"}',
    });

    // Hydrated audit progress_note restores narrative after page reload mid-run.
    const hydrated = deriveLiveSlotState({
      task: baseTask,
      started: true,
      tools: [],
      activity: [],
      hydratedNote: '两个 review subagent 已并行启动，正在复核 P2。',
    });
    expect(hydrated).toMatchObject({
      stage: 'narrating',
      narrative: '两个 review subagent 已并行启动，正在复核 P2。',
      footerKind: 'thinking',
      footerText: '正在思考',
    });
  });
});
