import { describe, expect, it } from 'vitest';
import type { Run, Task, TimelineEvent } from '@pegas/contracts';
import type { TaskDetailPayload } from '../web/src/api/client.js';
import { computeArchivedTaskIds } from '../web/src/hooks/useArchivedTasks.js';
import { fetchTimelineWithBackfill } from '../web/src/hooks/useWorkspaceData.js';
import { extractFileDiffLines } from '../web/src/components/studio/TurnArtifactDisclosure.js';
import { buildTaskTurns } from '../web/src/components/studio/turn-aggregator.js';
import { createRequire } from 'node:module';
const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const React = webRequire('react') as typeof import('react');
const { renderToStaticMarkup } = webRequire('react-dom/server') as typeof import('react-dom/server');
import { liveTaskStore } from '../web/src/api/live-task-store.js';
import { TaskFocusStatusBanner } from '../web/src/components/studio/TaskFocusStatusBanner.js';

function makeEvent(idx: number): TimelineEvent {
  const sec = String(idx).padStart(3, '0');
  return {
    id: `ev-${sec}`,
    taskId: null,
    runId: null,
    sourceChannel: 'web',
    externalMessageId: null,
    kind: 'user_message',
    content: `msg-${idx}`,
    steerConsumedByRunId: null,
    metadata: {},
    createdAt: `2026-12-01T10:00:${sec}.000Z`,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: null,
    title: 'Initial Task Goal',
    intent: 'Initial Task Goal',
    clarifiedGoal: 'Initial Task Goal',
    workspaceMode: { kind: 'none' },
    workerProfile: 'engineer',
    executionMode: 'standard',
    executorId: 'pi',
    status: 'running',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: 'run-2',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:20:00.000Z',
    ...overrides,
  };
}

function makeRun(id: string, createdAt: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    taskId: 'task-1',
    executorId: 'pi',
    executionMode: 'standard',
    status: 'succeeded',
    triggerKind: 'initial',
    triggerInstruction: null,
    pgid: null,
    leaseExpiresAt: null,
    branchName: null,
    worktreePath: null,
    worktreeCleanedAt: null,
    executorSessionRef: null,
    contextSnapshotPath: null,
    summary: null,
    errorMessage: null,
    startedAt: createdAt,
    finishedAt: null,
    createdAt,
    ...overrides,
  };
}

describe('V5 Codex Audit P1/P2 Regressions', () => {
  it('P1-6: backfills all 100 messages created during disconnect without leaving a 20-message gap', async () => {
    const allEvents = Array.from({ length: 120 }, (_, i) => makeEvent(i + 1));
    const calls: Array<{ before?: string; beforeId?: string }> = [];

    const result = await fetchTimelineWithBackfill(
      async ({ limit, before, beforeId }) => {
        calls.push({ before, beforeId });
        const eligible = before && beforeId
          ? allEvents.filter((e) => e.createdAt < before || (e.createdAt === before && e.id < beforeId))
          : allEvents;
        const page = eligible.slice(-limit);
        const oldest = page[0];
        return {
          events: page,
          hasMore: eligible.length > limit,
          oldestAt: oldest?.createdAt ?? null,
          oldestId: oldest?.id ?? null,
        };
      },
      { at: allEvents[19]!.createdAt, id: allEvents[19]!.id },
    );

    expect(calls).toHaveLength(2);
    expect(result.events.some((e) => e.id === 'ev-021')).toBe(true);
    expect(result.events.some((e) => e.id === 'ev-040')).toBe(true);
    expect(result.events.some((e) => e.id === 'ev-120')).toBe(true);
  });

  it('P1-7: preserves live steers and queued appends and never lets live steer hijack Turn 1 or Turn 2 retry', () => {
    const task = makeTask();
    const run1 = makeRun('run-1', '2026-12-01T10:00:00.000Z', { status: 'failed' });
    const run2 = makeRun('run-2', '2026-12-01T10:10:00.000Z', { status: 'running', triggerKind: 'retry_sibling' });

    const detail: TaskDetailPayload = {
      task,
      runs: [run1, run2],
      // Turn 1's opening user_message was truncated by 100-event cap; only a Turn 1 live steer & Turn 2 queued append exist
      events: [
        {
          id: 'ev-turn1-steer',
          taskId: task.id,
          runId: 'run-1',
          sourceChannel: 'web',
          externalMessageId: null,
          kind: 'user_message',
          content: 'Turn 1 mid-run steer',
          steerConsumedByRunId: null,
          metadata: { followUpMode: 'steer', followUpStatus: 'steered' },
          createdAt: '2026-12-01T10:02:00.000Z',
        },
        {
          id: 'ev-append-queued',
          taskId: task.id,
          runId: null,
          sourceChannel: 'web',
          externalMessageId: null,
          kind: 'user_message',
          content: 'After this round, update docs',
          steerConsumedByRunId: null,
          metadata: { followUpMode: 'append', followUpStatus: 'queued', queuedForAfterRunId: 'run-2' },
          createdAt: '2026-12-01T10:12:00.000Z',
        },
      ],
      artifacts: [],
      audit: [],
    };

    const turns = buildTaskTurns(task, detail);
    expect(turns).toHaveLength(2);
    // Turn 1 keeps clarifiedGoal and preserves its live steer in followUpMessages
    expect(turns[0]!.userText).toBe('Initial Task Goal');
    expect(turns[0]!.followUpMessages.map((m) => m.id)).toEqual(['ev-turn1-steer']);
    // Turn 2 retry_sibling does NOT hijack Turn 1's live steer, and keeps its queued append
    expect(turns[1]!.userText).toBe('第 2 轮续跑');
    expect(turns[1]!.followUpMessages.map((m) => m.id)).toEqual(['ev-append-queued']);
    expect(turns[1]!.followUpMessages[0]!.status).toBe('queued');
  });

  it('P1-8: returns null when selected file falls outside truncated preview and avoids suffix substring collisions', () => {
    const truncatedPreview = [
      'diff --git a/packages/web/src/index.ts b/packages/web/src/index.ts',
      '--- a/packages/web/src/index.ts',
      '+++ b/packages/web/src/index.ts',
      '+export const web = 1;',
    ];
    expect(extractFileDiffLines(truncatedPreview, 'packages/web/src/index.ts')).toEqual(truncatedPreview);
    // Must NOT falsely match packages/web/src/index.ts when looking for root src/index.ts
    expect(extractFileDiffLines(truncatedPreview, 'src/index.ts')).toBeNull();
  });

  it('v2.7: groups runs by authoritative turnId when present and attaches turnId-linked follow-ups', () => {
    const task = makeTask();
    const r1 = makeRun('run-a', '2026-12-01T10:00:00.000Z', { turnId: 'turn-alpha', status: 'waiting_approval' });
    const r2 = makeRun('run-b', '2026-12-01T10:02:00.000Z', { turnId: 'turn-alpha', status: 'succeeded', summary: 'Resumed under same turnId' });
    const r3 = makeRun('run-c', '2026-12-01T10:05:00.000Z', { turnId: 'turn-beta', status: 'succeeded', triggerInstruction: 'Second turn' });

    const detail: TaskDetailPayload = {
      task,
      runs: [r1, r2, r3],
      events: [
        {
          id: 'ev-turn-alpha-steer',
          taskId: task.id,
          runId: null,
          turnId: 'turn-alpha',
          sourceChannel: 'web',
          externalMessageId: null,
          kind: 'user_message',
          content: 'Note for alpha turn',
          steerConsumedByRunId: null,
          metadata: { followUpMode: 'steer', followUpStatus: 'steered' },
          createdAt: '2026-12-01T10:01:00.000Z',
        },
      ],
      artifacts: [],
      audit: [],
    };
    const turns = buildTaskTurns(task, detail);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.runs.map((r) => r.id)).toEqual(['run-a', 'run-b']);
    expect(turns[0]!.followUpMessages.map((m) => m.id)).toEqual(['ev-turn-alpha-steer']);
    expect(turns[1]!.userText).toBe('Second turn');
  });

  it('P1-4 matrix: resume_child NEVER splits from parentRun across all (parent.turnId, child.turnId) combinations', () => {
    const cases: Array<[string | null | undefined, string | null | undefined]> = [
      [null, null],
      [null, 'run-parent'], // pre-v2.7 parent + v2.7 resume_child
      ['turn-x', 'turn-x'],
      [undefined, 'turn-migrated'],
    ];
    for (const [parentTurnId, childTurnId] of cases) {
      const task = makeTask({ status: 'completed' });
      const parent = makeRun('run-parent', '2026-12-01T10:00:00.000Z', {
        turnId: parentTurnId,
        status: 'waiting_approval',
        triggerKind: 'initial',
      });
      const child = makeRun('run-child', '2026-12-01T10:02:00.000Z', {
        turnId: childTurnId,
        parentRunId: 'run-parent',
        triggerKind: 'resume_child',
        status: 'succeeded',
        summary: 'Approved and completed',
      });
      const turns = buildTaskTurns(task, { task, runs: [parent, child], events: [], artifacts: [], audit: [] });
      expect(turns).toHaveLength(1);
      expect(turns[0]!.runs.map((r) => r.id)).toEqual(['run-parent', 'run-child']);
      expect(turns[0]!.summary).toBe('Approved and completed');
    }
  });

  it('P2-1: flags didReachPrevNewest=false on 900 offline events so caller replaces stale window without gap', async () => {
    const allEvents = Array.from({ length: 920 }, (_, i) => ({
      ...makeEvent(i + 1),
      createdAt: `2026-12-01T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
    }));
    const result = await fetchTimelineWithBackfill(
      async ({ limit, before, beforeId }) => {
        const eligible = before && beforeId
          ? allEvents.filter((e) => e.createdAt < before || (e.createdAt === before && e.id < beforeId))
          : allEvents;
        const page = eligible.slice(-limit);
        const oldest = page[0];
        return {
          events: page,
          hasMore: eligible.length > limit,
          oldestAt: oldest?.createdAt ?? null,
          oldestId: oldest?.id ?? null,
        };
      },
      { at: allEvents[19]!.createdAt, id: allEvents[19]!.id },
      10,
    );
    expect(result.didReachPrevNewest).toBe(false);
    expect(result.hasMore).toBe(true);
  });

  it('P2-2: preserves v2.6.0 pending migration IDs per-item even when tasks has uiArchivedAt=null or task is outside 50-item cache', () => {
    const t = makeTask({ id: 't-old', uiArchivedAt: null });
    const pending = new Set(['t-old', 't-outside-50']);
    // Still pending -> kept archived
    expect(computeArchivedTaskIds([t], pending, new Map()).has('t-old')).toBe(true);
    expect(computeArchivedTaskIds([t], pending, new Map()).has('t-outside-50')).toBe(true);
    // Once only t-old succeeded and was removed from pending, t-outside-50 stays archived
    const afterPartial = new Set(['t-outside-50']);
    expect(computeArchivedTaskIds([t], afterPartial, new Map()).has('t-old')).toBe(false);
    expect(computeArchivedTaskIds([t], afterPartial, new Map()).has('t-outside-50')).toBe(true);
  });

  it('v2.7.3: isolates liveDelta by runId so Turn 1 text never leaks into Turn 2', () => {
    const taskId = 'task-delta-iso';
    liveTaskStore.appendDelta(taskId, 'Turn 1 partial ', 'run-1');
    liveTaskStore.appendDelta(taskId, 'output', 'run-1');
    let slice = liveTaskStore.getTaskSlice(taskId);
    expect(slice.liveDelta).toBe('Turn 1 partial output');
    expect(slice.liveDeltaRunId).toBe('run-1');

    // When Turn 2 (run-2) emits its first delta, Turn 1 text must be cleared immediately
    liveTaskStore.appendDelta(taskId, 'Turn 2 fresh', 'run-2');
    slice = liveTaskStore.getTaskSlice(taskId);
    expect(slice.liveDelta).toBe('Turn 2 fresh');
    expect(slice.liveDeltaRunId).toBe('run-2');

    liveTaskStore.resetTransientDeltas();
    expect(liveTaskStore.getTaskSlice(taskId).liveDelta).toBe('');
    expect(liveTaskStore.getTaskSlice(taskId).liveDeltaRunId).toBeUndefined();
  });

  it('displays the acceptance action only for the current successful delivery', () => {
    const render = (task: Task, acceptanceRunId: string | null) => renderToStaticMarkup(React.createElement(TaskFocusStatusBanner, {
      task, acceptanceRunId, turnCount: 1, headline: 'Delivery summary', archived: false, isRunning: false,
      taskApproval: null, onRefresh: () => undefined,
    }));
    const completed = makeTask({ status: 'completed', activeRunId: 'run-delivered', mergedAt: null });
    const ready = render(completed, 'run-delivered');
    expect(ready).toContain('待验收');
    expect(ready).toContain('>验收</button>');
    expect(ready).toContain('role="status"');
    expect(render(completed, 'run-old')).not.toContain('>验收</button>');
    expect(render(completed, null)).not.toContain('>验收</button>');
    const accepted = render({ ...completed, mergedAt: '2026-12-01T10:00:00.000Z' }, 'run-delivered');
    expect(accepted).toContain('已验收');
    expect(accepted).not.toContain('>验收</button>');
  });

  it('v2.7.3: TaskFocusStatusBanner renders human_intervention labels and approval payloadPreview', () => {
    const task = makeTask({ status: 'waiting_approval' });
    const hiHtml = renderToStaticMarkup(
      React.createElement(TaskFocusStatusBanner, {
        task,
        turnCount: 1,
        headline: 'Need human check',
        archived: false,
        isRunning: false,
        taskApproval: {
          id: 'appr-hi',
          taskId: task.id,
          runId: 'run-1',
          actionKind: 'human_intervention',
          summary: 'Manual step needed',
          payloadPreview: 'STEP_CONFIRM_PAYLOAD_42',
          status: 'pending',
          createdAt: '2026-12-01T10:00:00.000Z',
        },
        onRefresh: () => undefined,
      }),
    );
    expect(hiHtml).toContain('继续执行');
    expect(hiHtml).toContain('中止任务');
    expect(hiHtml).toContain('STEP_CONFIRM_PAYLOAD_42');

    const fsHtml = renderToStaticMarkup(
      React.createElement(TaskFocusStatusBanner, {
        task,
        turnCount: 1,
        headline: 'Destructive action',
        archived: false,
        isRunning: false,
        taskApproval: {
          id: 'appr-fs',
          taskId: task.id,
          runId: 'run-1',
          actionKind: 'destructive_fs',
          summary: 'Delete build dir',
          payloadPreview: 'rm -rf dist/',
          status: 'pending',
          createdAt: '2026-12-01T10:00:00.000Z',
        },
        onRefresh: () => undefined,
      }),
    );
    expect(fsHtml).toContain('批准执行');
    expect(fsHtml).toContain('拒绝');
    expect(fsHtml).toContain('rm -rf dist/');
  });
});
