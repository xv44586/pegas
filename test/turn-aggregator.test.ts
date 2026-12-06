import { describe, expect, it } from 'vitest';
import type { Run, Task } from '@pegas/contracts';
import type { TaskArtifactPayload, TaskDetailPayload } from '../web/src/api/client.js';
import { auditRowsToActivity, groupActivityEntries } from '../web/src/components/studio/run-activity-grouping.js';
import { buildTaskTurns, collectCumulativeFiles } from '../web/src/components/studio/turn-aggregator.js';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: null,
    title: 'Fix SSE reconnect',
    intent: 'Fix SSE reconnect',
    clarifiedGoal: null,
    workspaceMode: { kind: 'none' },
    workerProfile: 'engineer',
    executionMode: 'standard',
    executorId: 'pi',
    status: 'completed',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:10:00.000Z',
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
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
    summary: 'Done',
    errorMessage: null,
    startedAt: '2026-12-01T10:00:01.000Z',
    finishedAt: '2026-12-01T10:01:00.000Z',
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('V5 turn-aggregator & dynamic dispatch activity', () => {
  it('shows project check diagnostics only alongside their failed Run', () => {
    const task = makeTask({ activeRunId: 'run-2' });
    const first = makeRun({ status: 'failed', summary: null, errorMessage: '项目检查「Unit tests」失败（退出码 1）。' });
    const second = makeRun({ id: 'run-2', triggerKind: 'rework_child', createdAt: '2026-12-01T10:05:00.000Z' });
    const output = 'FAIL fixture test\nExpected 1 to equal 2';
    const turns = buildTaskTurns(task, {
      task, runs: [first, second], events: [], artifacts: [], audit: [
        { id: 1, runId: first.id, entryType: 'project_check', summary: first.errorMessage!, createdAt: first.createdAt,
          detailJson: JSON.stringify({ status: 'failed', outputPreview: output }) },
        { id: 2, runId: second.id, entryType: 'project_check', summary: '检查通过', createdAt: second.createdAt,
          detailJson: JSON.stringify({ status: 'passed', outputPreview: 'Successfully verified fixture' }) },
      ],
    });
    expect(turns[0]?.checkOutput).toBe(output);
    expect(turns[1]?.checkOutput).toBeUndefined();
  });

  it('merges resume_child runs into the same logical Turn, attributes artifacts by runId/time, and does not leak Telegram badge', () => {
    const task = makeTask();
    const run1 = makeRun({
      id: 'run-1',
      executorId: 'pi',
      status: 'waiting_approval',
      triggerKind: 'initial',
      createdAt: '2026-12-01T10:00:00.000Z',
    });
    const run2 = makeRun({
      id: 'run-2',
      executorId: 'dsh',
      status: 'succeeded',
      triggerKind: 'resume_child',
      parentRunId: 'run-1',
      summary: 'Approved and verified.',
      createdAt: '2026-12-01T10:02:00.000Z',
      finishedAt: '2026-12-01T10:03:00.000Z',
    });
    const run3 = makeRun({
      id: 'run-3',
      executorId: 'dsh',
      status: 'succeeded',
      triggerKind: 'rework_child',
      triggerInstruction: 'Add unit tests too',
      summary: 'Tests added.',
      createdAt: '2026-12-01T10:05:00.000Z',
      finishedAt: '2026-12-01T10:06:00.000Z',
    });
    const run4 = makeRun({
      id: 'run-4',
      executorId: 'dsh',
      status: 'succeeded',
      triggerKind: 'rework_child',
      triggerInstruction: 'Web reopen without new user_message',
      summary: 'Reopened via web.',
      createdAt: '2026-12-01T10:08:00.000Z',
      finishedAt: '2026-12-01T10:09:00.000Z',
    });

    const detail: TaskDetailPayload = {
      task,
      runs: [run1, run2, run3, run4],
      events: [
        {
          id: 'ev-1',
          taskId: task.id,
          runId: null,
          sourceChannel: 'telegram',
          externalMessageId: null,
          kind: 'user_message',
          content: 'Fix SSE reconnect',
          steerConsumedByRunId: null,
          metadata: {},
          createdAt: '2026-12-01T09:59:59.000Z',
        },
        {
          id: 'ev-2',
          taskId: task.id,
          runId: null,
          sourceChannel: 'telegram',
          externalMessageId: null,
          kind: 'user_message',
          content: 'Add unit tests too',
          steerConsumedByRunId: null,
          metadata: {},
          createdAt: '2026-12-01T10:04:50.000Z',
        },
      ],
      // Pass artifacts in backend DESC order (newest first) to verify ASC sorting
      artifacts: [
        {
          id: 'art-2',
          runId: 'run-3',
          kind: 'diff',
          title: 'Diff 2',
          filePath: 'test/sse.test.ts',
          mimeType: 'text/x-diff',
          createdAt: '2026-12-01T10:05:30.000Z',
          diff: {
            branch: 'feat/sse',
            commits: [],
            files: [
              { path: 'src/sse.ts', add: 15, del: 4 },
              { path: 'test/sse.test.ts', add: 40, del: 0 },
            ],
            lines: ['+it("reconnects")'],
            truncated: false,
          },
        },
        {
          id: 'art-1',
          runId: 'run-2',
          kind: 'diff',
          title: 'Diff 1',
          filePath: 'src/sse.ts',
          mimeType: 'text/x-diff',
          createdAt: '2026-12-01T10:02:30.000Z',
          diff: {
            branch: 'feat/sse',
            commits: [],
            files: [{ path: 'src/sse.ts', add: 12, del: 4 }],
            lines: ['+reconnect()'],
            truncated: false,
          },
        },
        {
          id: 'art-early',
          kind: 'file',
          title: 'Early context file',
          filePath: 'README.md',
          mimeType: 'text/markdown',
          createdAt: '2026-12-01T09:59:50.000Z',
        },
      ],
      audit: [
        {
          id: 1,
          runId: 'run-1',
          entryType: 'skill_loaded',
          summary: 'Loaded skill: sse-debug',
          createdAt: '2026-12-01T10:00:05.000Z',
        },
      ],
    };

    const turns = buildTaskTurns(task, detail);
    expect(turns).toHaveLength(3);
    expect(turns[0]!.runs.map((r) => r.id)).toEqual(['run-1', 'run-2']);
    expect(turns[0]!.sourceChannel).toBe('telegram');
    expect(turns[0]!.dispatchMeta).toContain('pi → dsh');
    expect(turns[0]!.activity.some((a) => a.kind === 'skill' && a.label.includes('sse-debug'))).toBe(true);
    expect(turns[0]!.activity.some((a) => a.kind === 'dispatch' && a.label.includes('pi → dsh'))).toBe(true);
    // Early artifact without runId falls back to Turn 0 (not last turn), plus run-2 artifact
    expect(turns[0]!.artifacts.map((a) => a.id)).toEqual(['art-early', 'art-1']);

    expect(turns[1]!.userText).toBe('Add unit tests too');
    expect(turns[1]!.sourceChannel).toBe('telegram');
    expect(turns[1]!.artifacts.map((a) => a.id)).toEqual(['art-2']);

    // Turn 3 has no new user_message: must default to 'web', not reuse Turn 2's Telegram badge
    expect(turns[2]!.userText).toBe('Web reopen without new user_message');
    expect(turns[2]!.sourceChannel).toBe('web');

    // collectCumulativeFiles must keep latest (art-2: add=15) even when input is DESC
    const cumulative = collectCumulativeFiles(detail.artifacts);
    const sseEntry = cumulative.find((f) => f.path === 'src/sse.ts');
    expect(sseEntry?.add).toBe(15);
    expect(cumulative.map((f) => f.path)).toEqual(['README.md', 'src/sse.ts', 'test/sse.test.ts']);
  });

  it('groups dispatch and skill audit rows into distinct segments without merging into tool batches', () => {
    const entries = auditRowsToActivity([
      { id: 1, runId: 'r1', entryType: 'tool_call', summary: 'read_file a.ts', createdAt: '2026-12-01T10:00:00.000Z' },
      { id: 2, runId: 'r1', entryType: 'executor_dispatch', summary: 'Switched to dsh', createdAt: '2026-12-01T10:00:01.000Z' },
      { id: 3, runId: 'r1', entryType: 'tool_call', summary: 'bash npm test', createdAt: '2026-12-01T10:00:02.000Z' },
    ]);
    const segments = groupActivityEntries(entries);
    expect(segments.map((s) => s.kind)).toEqual(['tool_batch', 'dispatch', 'tool_batch']);
  });
});

it('shows the latest owned snapshot for each workspace, including a later clean snapshot', () => {
  const snapshot = (id: number, workspace: string, changed: boolean): TaskArtifactPayload => ({
    id: `art-${id}`, kind: 'diff', runId: `run-${id}`, title: 'Fixture diff', filePath: `/artifacts/${id}.diff`, mimeType: 'text/x-diff',
    createdAt: `2026-12-01T10:00:0${id}.000Z`, diff: {
      ownedSnapshot: true, worktreePath: workspace, branch: `pegas/${workspace}`,
      commits: [], files: changed ? [{ path: 'src/app.ts', add: id, del: 0 }] : [], lines: [], truncated: false,
    },
  });
  const first = snapshot(1, '/worktrees/first', true);
  const second = snapshot(2, '/worktrees/second', true);
  expect(collectCumulativeFiles([second, first]).map(({ workspace, add }) => [workspace, add])).toEqual([
    ['/worktrees/first', 1], ['/worktrees/second', 2],
  ]);
  const reverted = snapshot(3, '/worktrees/first', false);
  expect(collectCumulativeFiles([reverted, first, second]).map(({ workspace, add }) => [workspace, add])).toEqual([
    ['/worktrees/second', 2],
  ]);
});

it('does not duplicate a turn opening user_message as a steer follow-up when its timestamp is slightly after the run', () => {
  const task: Task = {
    id: 'task-dup',
    projectId: null,
    title: '发测试消息',
    intent: '发测试消息',
    clarifiedGoal: '发测试消息',
    status: 'completed',
    executorId: 'pi',
    workerProfile: 'life_ops',
    activeRunId: 'run-2',
    createdAt: '2026-12-06T09:17:00.000Z',
    updatedAt: '2026-12-06T09:18:10.000Z',
  };
  const detail: TaskDetailPayload = {
    task,
    runs: [
      {
        id: 'run-1', taskId: task.id, executorId: 'pi', status: 'completed',
        triggerKind: 'initial', triggerInstruction: '发测试消息',
        createdAt: '2026-12-06T09:17:00.000Z', finishedAt: '2026-12-06T09:17:10.000Z',
      },
      {
        id: 'run-2', taskId: task.id, executorId: 'pi', status: 'completed',
        triggerKind: 'reopen', triggerInstruction: '依然无反应',
        createdAt: '2026-12-06T09:18:00.000Z', finishedAt: '2026-12-06T09:18:10.000Z',
      },
    ],
    events: [
      {
        id: 'ev-1', taskId: task.id, runId: 'run-1', kind: 'user_message',
        content: '发测试消息', metadata: {}, sourceChannel: 'web',
        createdAt: '2026-12-06T09:17:00.000Z',
      },
      {
        id: 'ev-2', taskId: task.id, runId: 'run-2', kind: 'user_message',
        content: '依然无反应', metadata: {}, sourceChannel: 'web',
        createdAt: '2026-12-06T09:18:00.250Z',
      },
    ],
    artifacts: [],
    audit: [],
  };
  const turns = buildTaskTurns(task, detail);
  expect(turns).toHaveLength(2);
  expect(turns[1]!.userText).toBe('依然无反应');
  expect(turns[1]!.followUpMessages).toEqual([]);
});
