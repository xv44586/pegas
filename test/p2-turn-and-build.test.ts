import { describe, expect, it } from 'vitest';
import type { Run, Task, TimelineEvent } from '@pegas/contracts';
import type { TaskDetailPayload } from '../web/src/api/client.js';
import type { ActivityEntry } from '../web/src/components/studio/run-activity-grouping.js';
import type { ToolCallItem } from '../web/src/components/tool-trace/RunToolTrace.js';
import { buildTaskTurns } from '../web/src/components/studio/turn-aggregator.js';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-p2',
    projectId: null,
    title: 'Wave 3B Regression Task',
    intent: 'Wave 3B Regression Task',
    clarifiedGoal: 'Wave 3B Regression Task',
    workspaceMode: { kind: 'none' },
    workerProfile: 'engineer',
    executionMode: 'standard',
    executorId: 'pi',
    status: 'running',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:10:00.000Z',
    ...overrides,
  };
}

function makeRun(id: string, createdAt: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    taskId: 'task-p2',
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

function makeUserMessage(id: string, createdAt: string, content: string, overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    id,
    taskId: 'task-p2',
    runId: null,
    sourceChannel: 'web',
    externalMessageId: null,
    kind: 'user_message',
    content,
    steerConsumedByRunId: null,
    metadata: {},
    createdAt,
    ...overrides,
  };
}

describe('P2 Turn Aggregator & Build Regressions (Wave 3B)', () => {
  it('I-13: keeps parent before resume_child on same-ms createdAt without splitting or cross-turn mis-merge', () => {
    const task = makeTask({ status: 'completed' });
    const sameMs = '2026-12-01T10:00:00.000Z';

    const parent = makeRun('run-parent', sameMs, {
      triggerKind: 'initial',
      status: 'waiting_approval',
      turnId: null,
    });
    const child = makeRun('run-child', sameMs, {
      triggerKind: 'resume_child',
      parentRunId: 'run-parent',
      status: 'succeeded',
      turnId: null,
      summary: 'Approved and resumed',
    });
    const turn2Parent = makeRun('run-t2-parent', '2026-12-01T10:05:00.000Z', {
      triggerKind: 'rework_child',
      triggerInstruction: 'Follow-up turn',
      status: 'waiting_approval',
      turnId: null,
    });
    const turn2Child = makeRun('run-t2-child', '2026-12-01T10:05:00.000Z', {
      triggerKind: 'resume_child',
      parentRunId: 'run-t2-parent',
      status: 'succeeded',
      turnId: null,
      summary: 'Turn 2 resumed',
    });

    // Deliberately pass [resume_child, parent] in reversed order for both turns
    const detail: TaskDetailPayload = {
      task,
      runs: [child, parent, turn2Child, turn2Parent],
      events: [],
      artifacts: [],
      audit: [],
    };

    const turns = buildTaskTurns(task, detail);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.runs.map((r) => r.id)).toEqual(['run-parent', 'run-child']);
    expect(turns[0]!.summary).toBe('Approved and resumed');
    expect(turns[1]!.runs.map((r) => r.id)).toEqual(['run-t2-parent', 'run-t2-child']);
    expect(turns[1]!.summary).toBe('Turn 2 resumed');
  });

  it('I-13: orders multi-hop same-ms resume_child chain topologically (parent -> child1 -> child2)', () => {
    const task = makeTask({ status: 'completed' });
    const sameMs = '2026-12-01T10:00:00.000Z';
    const r1 = makeRun('run-z', sameMs, { triggerKind: 'initial', status: 'waiting_approval' });
    const r2 = makeRun('run-a', sameMs, { triggerKind: 'resume_child', parentRunId: 'run-z', status: 'waiting_approval' });
    const r3 = makeRun('run-m', sameMs, { triggerKind: 'resume_child', parentRunId: 'run-a', status: 'succeeded', summary: 'Final' });

    const turns = buildTaskTurns(task, {
      task,
      runs: [r3, r2, r1],
      events: [],
      artifacts: [],
      audit: [],
    });

    expect(turns).toHaveLength(1);
    expect(turns[0]!.runs.map((r) => r.id)).toEqual(['run-z', 'run-a', 'run-m']);
    expect(turns[0]!.summary).toBe('Final');
  });

  it('I-14: mergeLiveForRun deduplicates liveActivity and liveTools strictly by callId without duplicating or dropping out-of-order calls', () => {
    const task = makeTask({ status: 'running', activeRunId: 'run-1' });
    const run1 = makeRun('run-1', '2026-12-01T10:00:00.000Z', { status: 'running' });

    // Audit already persisted call-2 (finished first), while call-1 is still running in liveActivity
    const detail: TaskDetailPayload = {
      task,
      runs: [run1],
      events: [],
      artifacts: [],
      audit: [
        {
          id: 101,
          runId: 'run-1',
          entryType: 'tool_call',
          summary: 'read_file b.ts',
          detailJson: JSON.stringify({ callId: 'call-2', ok: true, exitCode: 0 }),
          createdAt: '2026-12-01T10:00:02.000Z',
        },
      ],
    };

    const liveActivity: ActivityEntry[] = [
      {
        kind: 'tool',
        id: 'run-1:call-1',
        runId: 'run-1',
        toolName: 'bash',
        category: 'terminal',
        argsPreview: 'pnpm test',
        status: 'running',
      },
      {
        kind: 'tool',
        id: 'run-1:call-2',
        runId: 'run-1',
        toolName: 'read_file',
        category: 'read',
        argsPreview: 'b.ts',
        status: 'done',
      },
    ];

    const turnsFromAct = buildTaskTurns(task, detail, liveActivity, []);
    const actTools = turnsFromAct[0]!.activity.filter((a) => a.kind === 'tool');
    expect(actTools).toHaveLength(2);
    expect(actTools.map((t) => t.id)).toEqual(['audit-tool:101', 'run-1:call-1']);

    // Also verify the liveTools fallback path when liveActivity is empty
    const liveTools: ToolCallItem[] = [
      {
        id: 'run-1:call-1',
        runId: 'run-1',
        name: 'bash',
        args: 'pnpm test',
        status: 'running',
        duration: '1s',
        output: '',
      },
      {
        id: 'run-1:call-2',
        runId: 'run-1',
        name: 'read_file',
        args: 'b.ts',
        status: 'done',
        duration: '0.2s',
        output: 'ok',
      },
    ];

    const turnsFromTools = buildTaskTurns(task, detail, [], liveTools);
    const fallbackTools = turnsFromTools[0]!.activity.filter((a) => a.kind === 'tool');
    expect(fallbackTools).toHaveLength(2);
    expect(fallbackTools.map((t) => t.id)).toEqual(['audit-tool:101', 'live:run-1:call-1']);
  });

  it('I-14: attributes unmatched early user_messages by timestamp to nearest preceding turn instead of blindly to the last turn', () => {
    const task = makeTask({ status: 'completed' });
    const r1 = makeRun('run-1', '2026-12-01T10:00:00.000Z', { triggerKind: 'initial' });
    const r2 = makeRun('run-2', '2026-12-01T10:10:00.000Z', { triggerKind: 'rework_child', triggerInstruction: 'Turn 2' });
    const r3 = makeRun('run-3', '2026-12-01T10:20:00.000Z', { triggerKind: 'rework_child', triggerInstruction: 'Turn 3' });

    const detail: TaskDetailPayload = {
      task,
      runs: [r1, r2, r3],
      events: [
        makeUserMessage('ev-open', '2026-12-01T09:59:50.000Z', 'Initial request'),
        // Unmatched early ordinary user_message right after Turn 1 started (before Turn 2)
        makeUserMessage('ev-early-unmatched', '2026-12-01T10:02:00.000Z', 'Early note during Turn 1'),
        // Unmatched message during Turn 2 (before Turn 3)
        makeUserMessage('ev-mid-unmatched', '2026-12-01T10:12:00.000Z', 'Mid note during Turn 2'),
      ],
      artifacts: [],
      audit: [],
    };

    const turns = buildTaskTurns(task, detail);
    expect(turns).toHaveLength(3);
    expect(turns[0]!.userText).toBe('Initial request');
    // ev-early-unmatched must NOT land on Turn 3 (index 2); it belongs to Turn 1 (index 0) or Turn 2 primary
    expect(turns[2]!.followUpMessages).toHaveLength(0);
    // Specifically: ev-early-unmatched is before r2 (10:10) so Turn 2 primary picks it OR if Turn 2 has its own primary, it stays on Turn 1.
    // Test with Turn 2 and Turn 3 having their own primary messages so both unmatched messages are strictly in second pass:
    const detailWithPrimaries: TaskDetailPayload = {
      task,
      runs: [r1, r2, r3],
      events: [
        makeUserMessage('ev-open', '2026-12-01T09:59:50.000Z', 'Initial request'),
        makeUserMessage('ev-early-extra', '2026-12-01T10:02:00.000Z', 'Extra note during Turn 1'),
        makeUserMessage('ev-t2-open', '2026-12-01T10:09:55.000Z', 'Turn 2 prompt'),
        makeUserMessage('ev-t2-extra', '2026-12-01T10:12:00.000Z', 'Extra note during Turn 2'),
        makeUserMessage('ev-t3-open', '2026-12-01T10:19:55.000Z', 'Turn 3 prompt'),
      ],
      artifacts: [],
      audit: [],
    };

    const turns2 = buildTaskTurns(task, detailWithPrimaries);
    expect(turns2).toHaveLength(3);
    expect(turns2[0]!.followUpMessages.map((m) => m.id)).toEqual(['ev-early-extra']);
    expect(turns2[1]!.followUpMessages.map((m) => m.id)).toEqual(['ev-t2-extra']);
    expect(turns2[2]!.followUpMessages).toEqual([]);
  });
});
