import { describe, expect, it } from 'vitest';
import type { Task, TaskLivenessSnapshot } from '@pegas/contracts';
import { countTasksByTab, filterTasksByTab, groupTasksForRail } from '../web/src/components/studio/task-filter.js';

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
    createdAt: '2026-12-06T02:00:00.000Z',
    updatedAt: '2026-12-06T02:05:00.000Z',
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
    lastCheckedAt: '2026-12-06T02:10:00.000Z',
  };
}

describe('V6 task-filter & left-rail status alignment', () => {
  it('keeps decide/running/review/done strictly mutually exclusive even with stalled and stale snapshots', () => {
    const tApproval = makeTask('a', 'waiting_approval');
    const tFailed = makeTask('f', 'failed');
    const tStalled = makeTask('s', 'running');
    const tDoneStale = makeTask('d', 'completed', { mergedAt: '2026-12-06T01:00:00.000Z' });
    const tReview = makeTask('r', 'completed', { mergedAt: null });
    const tRunning = makeTask('x', 'running');
    const tasks = [tApproval, tFailed, tStalled, tDoneStale, tReview, tRunning];
    const liveness: Record<string, TaskLivenessSnapshot> = {
      s: makeSnap('s', 'stalled'),
      d: makeSnap('d', 'stalled'),
    };
    const archived = new Set(['a']);

    expect(filterTasksByTab(tasks, 'decide', liveness, archived).map((t) => t.id)).toEqual(['a', 'f', 's']);
    expect(filterTasksByTab(tasks, 'running', liveness, archived).map((t) => t.id)).toEqual(['x']);
    expect(filterTasksByTab(tasks, 'review', liveness, archived).map((t) => t.id)).toEqual(['r']);
    expect(filterTasksByTab(tasks, 'done', liveness, archived).map((t) => t.id)).toEqual(['d']);
    expect(countTasksByTab(tasks, liveness, archived)).toEqual({
      all: 6,
      decide: 3,
      running: 1,
      review: 1,
      done: 1,
      archived: 1,
    });
  });

  it('groups all 8 Task.status values + mergedAt into V7 left-rail buckets', () => {
    const now = new Date('2026-12-06T12:00:00');
    const todayIso = new Date('2026-12-06T09:00:00').toISOString();
    const yesterdayIso = new Date('2026-12-05T15:00:00').toISOString();
    const fourDaysAgoIso = new Date('2026-12-02T10:00:00').toISOString();
    const tenDaysAgoIso = new Date('2026-11-26T10:00:00').toISOString();

    const tasks = [
      makeTask('wait-approval', 'waiting_approval', { updatedAt: todayIso }),
      makeTask('clarify', 'clarifying', { updatedAt: todayIso }),
      makeTask('budget', 'waiting_continue', { updatedAt: todayIso }),
      makeTask('unmerged', 'completed', { mergedAt: null, updatedAt: todayIso }),
      makeTask('running', 'running', { updatedAt: todayIso }),
      makeTask('queued', 'queued', { updatedAt: todayIso }),
      makeTask('done-today', 'completed', { mergedAt: todayIso, updatedAt: todayIso }),
      makeTask('failed-yesterday', 'failed', { updatedAt: yesterdayIso }),
      makeTask('cancelled-4d', 'cancelled', { updatedAt: fourDaysAgoIso }),
      makeTask('done-10d', 'completed', { mergedAt: tenDaysAgoIso, updatedAt: tenDaysAgoIso }),
    ];

    const grouped = groupTasksForRail(tasks, {}, now);
    expect(grouped.decide.map((t) => t.id)).toEqual(['wait-approval', 'clarify', 'budget', 'failed-yesterday']);
    expect(grouped.running.map((t) => t.id)).toEqual(['running', 'queued']);
    expect(grouped.today.map((t) => t.id)).toEqual(['unmerged', 'done-today']);
    expect(grouped.yesterday.map((t) => t.id)).toEqual([]);
    expect(grouped.last7Days.map((t) => t.id)).toEqual(['cancelled-4d']);
  });
});
