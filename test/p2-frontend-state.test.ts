import { createRequire } from 'node:module';
import { ActiveTaskDock } from '../web/src/components/studio/ActiveTaskDock.js';
import { describe, expect, it, vi } from 'vitest';
import type { Task, TaskLivenessSnapshot } from '@pegas/contracts';
import { ApiError, type TaskDetailPayload } from '../web/src/api/client.js';
import { LiveTaskStore, liveTaskStore } from '../web/src/api/live-task-store.js';
import { formatApprovalError } from '../web/src/components/studio/useApprovalAction.js';
import { mergeOlderTaskEvents, resolveTurnLiveDelta } from '../web/src/components/studio/TaskFocusView.js';
import { seedPendingMigrationIfNeeded } from '../web/src/hooks/useArchivedTasks.js';
import { applyTaskArchivePatch } from '../web/src/hooks/useWorkspaceData.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');

function makeLiveness(
  taskId: string,
  overrides: Partial<TaskLivenessSnapshot> = {},
): TaskLivenessSnapshot {
  return {
    taskId,
    runId: `run-${taskId}`,
    health: 'healthy',
    elapsedSec: 12,
    lastActivityAgoSec: 2,
    currentPhase: 'working',
    tailPreview: 'ok',
    lastCheckedAt: '2026-12-04T00:00:00.000Z',
    processAlive: false,
    leaseExpired: false,
    reportMode: 'silent',
    ...overrides,
  };
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    projectId: null,
    title: `Task ${id}`,
    intent: `Intent ${id}`,
    clarifiedGoal: `Goal ${id}`,
    workspaceMode: { kind: 'none' },
    workerProfile: 'engineer',
    executionMode: 'standard',
    executorId: 'pi',
    status: 'running',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: `run-${id}`,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    ...overrides,
  };
}

describe('Wave 3 Batch 3A: Frontend State & LiveTaskStore', () => {
  it('16a: clearRunLive clears deltas/tools/activity scoped by runId or entire task while preserving liveness', () => {
    const store = new LiveTaskStore();
    store.appendDelta('t1', 'hello ', 'run-1');
    store.upsertTool('t1', {
      id: 'run-1:c1',
      runId: 'run-1',
      name: 'bash',
      args: 'ls',
      status: 'done',
      duration: '完成',
      output: '',
    });
    store.upsertTool('t1', {
      id: 'run-2:c2',
      runId: 'run-2',
      name: 'read',
      args: 'a.ts',
      status: 'done',
      duration: '完成',
      output: '',
    });
    store.addActivityEntry('t1', {
      kind: 'note',
      id: 'n1',
      runId: 'run-1',
      text: 'step 1',
      createdAt: '2026-12-04T00:00:01.000Z',
    });
    store.addActivityEntry('t1', {
      kind: 'note',
      id: 'n2',
      runId: 'run-2',
      text: 'step 2',
      createdAt: '2026-12-04T00:00:02.000Z',
    });
    store.setLiveness(makeLiveness('t1', { health: 'healthy' }));

    // Clear only run-1
    store.clearRunLive('t1', 'run-1');
    const afterRun1 = store.getTaskSlice('t1');
    expect(afterRun1.liveDelta).toBe('');
    expect(afterRun1.tools.map((t) => t.id)).toEqual(['run-2:c2']);
    expect(afterRun1.activity.map((a) => a.id)).toEqual(['n2']);
    expect(afterRun1.liveness?.taskId).toBe('t1');

    // Clear entire task live state
    store.clearRunLive('t1');
    const afterAll = store.getTaskSlice('t1');
    expect(afterAll.tools).toEqual([]);
    expect(afterAll.activity).toEqual([]);
    expect(afterAll.liveDelta).toBe('');
    expect(afterAll.liveness?.taskId).toBe('t1');
  });

  it('16a: evictTask removes deltas, tools, activity, eventSeq, and liveness (updating stalled set)', () => {
    const store = new LiveTaskStore();
    store.appendDelta('t-evict', 'streaming...', 'run-e');
    store.bumpEventSeq('t-evict');
    store.setLiveness(makeLiveness('t-evict', { health: 'stalled', processAlive: false }));
    expect(store.getStalledTaskIds()).toEqual(['t-evict']);

    store.evictTask('t-evict');
    const slice = store.getTaskSlice('t-evict');
    expect(slice.liveDelta).toBe('');
    expect(slice.tools).toEqual([]);
    expect(slice.activity).toEqual([]);
    expect(slice.liveness).toBeUndefined();
    expect(slice.eventSeq).toBe(0);
    expect(store.getStalledTaskIds()).toEqual([]);
  });

  it('16a: LRU eviction caps inactive tasks at 40 while protecting subscribed and live-process tasks', () => {
    const store = new LiveTaskStore();
    // Subscribe to task-0 and mark task-1 as processAlive
    const unsub0 = store.subscribeTask('task-0', () => undefined);
    store.appendDelta('task-0', 'subscribed-delta', 'r0');
    store.setLiveness(makeLiveness('task-1', { processAlive: true }));
    store.appendDelta('task-1', 'alive-delta', 'r1');

    // Write 45 inactive tasks (task-2 .. task-46)
    for (let i = 2; i < 47; i += 1) {
      store.appendDelta(`task-${i}`, `delta-${i}`, `r${i}`);
    }

    // Protected tasks remain intact
    expect(store.getTaskSlice('task-0').liveDelta).toBe('subscribed-delta');
    expect(store.getTaskSlice('task-1').liveDelta).toBe('alive-delta');
    // Oldest inactive tasks (task-2..task-8) were evicted to keep <= 40 total
    expect(store.getTaskSlice('task-2').liveDelta).toBe('');
    expect(store.getTaskSlice('task-3').liveDelta).toBe('');
    // Most recent tasks remain intact
    expect(store.getTaskSlice('task-46').liveDelta).toBe('delta-46');
    expect(store.getTaskSlice('task-20').liveDelta).toBe('delta-20');

    unsub0();
  });

  it('16a: stalledTaskIds keeps stable reference and only notifies when stalled set changes', () => {
    const store = new LiveTaskStore();
    const onStalledChange = vi.fn();
    const unsub = store.subscribeStalledTaskIds(onStalledChange);

    const ref0 = store.getStalledTaskIds();
    expect(ref0).toEqual([]);

    // Healthy task update must not notify or change reference
    store.setLiveness(makeLiveness('t-a', { health: 'healthy' }));
    expect(onStalledChange).toHaveBeenCalledTimes(0);
    expect(store.getStalledTaskIds()).toBe(ref0);

    // Transition to stalled notifies once and updates sorted list
    store.setLiveness(makeLiveness('t-b', { health: 'stalled' }));
    expect(onStalledChange).toHaveBeenCalledTimes(1);
    const ref1 = store.getStalledTaskIds();
    expect(ref1).toEqual(['t-b']);
    expect(ref1).not.toBe(ref0);

    // Updating elapsedSec on already-stalled task must NOT notify or change reference
    store.setLiveness(makeLiveness('t-b', { health: 'stalled', elapsedSec: 99 }));
    expect(onStalledChange).toHaveBeenCalledTimes(1);
    expect(store.getStalledTaskIds()).toBe(ref1);

    // Adding second stalled task updates sorted order
    store.setLiveness(makeLiveness('t-a', { health: 'stalled' }));
    expect(onStalledChange).toHaveBeenCalledTimes(2);
    expect(store.getStalledTaskIds()).toEqual(['t-a', 't-b']);

    // Recovering t-b removes it from stalled list
    store.setLiveness(makeLiveness('t-b', { health: 'healthy' }));
    expect(onStalledChange).toHaveBeenCalledTimes(3);
    expect(store.getStalledTaskIds()).toEqual(['t-a']);

    unsub();
  });

  it('16a: singleton liveTaskStore exposes clearRunLive and evictTask', () => {
    liveTaskStore.appendDelta('singleton-t', 'abc', 'r1');
    expect(liveTaskStore.getTaskSlice('singleton-t').liveDelta).toBe('abc');
    liveTaskStore.clearRunLive('singleton-t', 'r1');
    expect(liveTaskStore.getTaskSlice('singleton-t').liveDelta).toBe('');
    liveTaskStore.evictTask('singleton-t');
    expect(liveTaskStore.getTaskSlice('singleton-t').eventSeq).toBe(0);
  });

  it('13a/17: ApiError preserves structured status, code, cause, and message', () => {
    const cause = { code: 'approval_payload_drift', message: 'changed' };
    const err = new ApiError(409, 'HTTP 409: {"code":"approval_payload_drift"}', {
      code: 'approval_payload_drift',
      cause,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.name).toBe('ApiError');
    expect(err.status).toBe(409);
    expect(err.code).toBe('approval_payload_drift');
    expect(err.cause).toEqual(cause);
    expect(err.message).toContain('HTTP 409');
  });

  it('17: formatApprovalError prioritizes structured ApiError status/code and retains legacy message fallback', () => {
    const drift = formatApprovalError(
      new ApiError(409, 'HTTP 409: mismatch', { code: 'approval_payload_drift' }),
    );
    expect(drift.isConflictOrHandled).toBe(true);
    expect(drift.message).toContain('参数漂移');

    const notFound = formatApprovalError(new ApiError(404, 'HTTP 404: missing'));
    expect(notFound.isConflictOrHandled).toBe(true);
    expect(notFound.message).toContain('其他端处理完成');

    const conflict = formatApprovalError(
      new ApiError(409, 'HTTP 409: already handled', { code: 'already_resolved' }),
    );
    expect(conflict.isConflictOrHandled).toBe(true);

    const budget = formatApprovalError(
      new ApiError(409, 'HTTP 409: budget', { code: 'daily_budget_reached' }),
    );
    expect(budget.isConflictOrHandled).toBe(false);
    expect(budget.message).toContain('HTTP 409');

    const serverErr = formatApprovalError(new ApiError(500, 'HTTP 500: internal'));
    expect(serverErr.isConflictOrHandled).toBe(false);

    // Legacy Error fallback
    const legacy404 = formatApprovalError(new Error('HTTP 404: Not Found'));
    expect(legacy404.isConflictOrHandled).toBe(true);
    const legacyBudget = formatApprovalError(new Error('HTTP 409: daily_budget_reached'));
    expect(legacyBudget.isConflictOrHandled).toBe(false);
  });

  it('13a: applyTaskArchivePatch updates existing task in-place and prepends unknown tasks', () => {
    const t1 = makeTask('t1', { uiArchivedAt: null });
    const t2 = makeTask('t2', { uiArchivedAt: null });
    const patched = applyTaskArchivePatch([t1, t2], { ...t2, status: 'completed', activeRunId: 'old', uiArchivedAt: '2026-12-04T01:00:00.000Z' });
    expect(patched).toHaveLength(2);
    expect(patched[0]!.id).toBe('t1');
    expect(patched[1]!.uiArchivedAt).toBe('2026-12-04T01:00:00.000Z');

    expect(patched[1]).toMatchObject({ status: 'running', activeRunId: t2.activeRunId });

    const prepended = applyTaskArchivePatch(patched, makeTask('t3'));
    expect(prepended.map((t) => t.id)).toEqual(['t3', 't1', 't2']);
  });
  it('keeps the replacement event window when an old cursor returns', () => {
    const task = makeTask('task');
    const at = task.createdAt;
    const detail: TaskDetailPayload = {
      task, runs: [], events: [], hasMoreEvents: true, oldestEventAt: at, oldestEventId: 'new', artifacts: [], audit: [],
    };
    const page = { events: [], oldestAt: null, oldestId: null, hasMore: false };
    expect(mergeOlderTaskEvents(detail, { taskId: task.id, at, id: 'old' }, page)).toBe(detail);
    expect(mergeOlderTaskEvents(detail, { taskId: task.id, at, id: 'new' }, page)).toMatchObject({
      hasMoreEvents: false, oldestEventId: null,
    });
  });

  it('migrates local-only archives and discards stale 2.7 archive copies', () => {
    const data = new Map([['pegas:archived-tasks:v1', '["legacy-task"]']]);
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
    };
    expect([...seedPendingMigrationIfNeeded(storage)]).toEqual(['legacy-task']);
    data.set('pegas:archived-tasks:migrated-v27', '1');
    expect(seedPendingMigrationIfNeeded(storage).size).toBe(0);
    expect(JSON.parse(data.get('pegas:archived-tasks:pending-migrate:v1')!)).toEqual([]);
  });

  it('keeps streamed output on the turn that owns the active run', () => {
    const resumedTurn = { runs: [{ id: 'run-resumed' }] };
    const unrelatedTurn = { runs: [{ id: 'run-later' }] };
    expect(resolveTurnLiveDelta(resumedTurn, 'run-resumed', 'Streaming result', 'run-resumed')).toBe('Streaming result');
    expect(resolveTurnLiveDelta(unrelatedTurn, 'run-resumed', 'Streaming result', 'run-resumed')).toBeUndefined();
    expect(resolveTurnLiveDelta(resumedTurn, 'run-later', 'Stale result', 'run-resumed')).toBeUndefined();
  });

  it('keeps completed items out of the active conversation dock', () => {
    const html = renderToStaticMarkup(createElement(ActiveTaskDock, {
      tasks: [makeTask('finished', { status: 'completed' }), makeTask('pending', { status: 'clarifying' })],
      approvals: [], livenessByTask: {}, archivedTaskIds: new Set(), selectedTaskId: null, targetTaskId: null,
      onOpenTask: () => undefined, onSelectTarget: () => undefined,
    }));
    expect(html).not.toContain('Task finished');
    expect(html).toContain('Task pending');
    expect(html).toContain('待补充');
  });

});
