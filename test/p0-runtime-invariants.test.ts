import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Run, Task } from '../packages/contracts/src/index.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { recordWorkerApproval } from '../server/src/executor/run-approval.js';
import { supersedeAndRerunTask } from '../server/src/executor/run-followups.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { WorkerSlotScheduler } from '../server/src/executor/slot-scheduler.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

function makeTask(id: string, activeRunId: string | null, status: Task['status'] = 'running'): Task {
  const now = new Date().toISOString();
  return {
    id,
    projectId: null,
    title: `Task ${id}`,
    intent: 'test intent',
    clarifiedGoal: 'test goal',
    workspaceMode: { kind: 'scratch' },
    workerProfile: 'general',
    executionMode: 'standard',
    executorId: 'mock',
    status,
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId,
    createdAt: now,
    updatedAt: now,
  };
}

function makeRun(id: string, taskId: string, status: Run['status'] = 'running'): Run {
  const now = new Date().toISOString();
  return {
    id,
    taskId,
    executorId: 'mock',
    executionMode: 'standard',
    status,
    parentRunId: null,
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
    startedAt: now,
    finishedAt: null,
    createdAt: now,
  };
}

describe('P0 Runtime & Storage Invariants (Batch 1A)', () => {
  it('restores TransactionManager #depth to 0 and rolls back safely when COMMIT throws', () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-tx-invariant-'));
    const tx = new TransactionManager(join(home, 'test.db'));
    const ops = new OpsRepository(tx);
    try {
      const origExec = tx.db.exec.bind(tx.db);
      let failNextCommit = true;
      vi.spyOn(tx.db, 'exec').mockImplementation((sql: string) => {
        if (failNextCommit && sql === 'COMMIT') {
          failNextCommit = false;
          throw new Error('simulated SQLITE_BUSY on COMMIT');
        }
        return origExec(sql);
      });

      expect(() => {
        tx.run(() => {
          ops.setKv('should_rollback', { ok: false });
        });
      }).toThrow('simulated SQLITE_BUSY on COMMIT');

      // Connection must not retain an uncommitted transaction and rolled back the write
      expect((tx.db as { isTransaction?: boolean }).isTransaction).toBe(false);
      expect(ops.getKv('should_rollback')).toBeNull();

      // Subsequent transaction must start at depth 0 (BEGIN IMMEDIATE, not SAVEPOINT sp_-1) and commit cleanly
      const result = tx.run(() => {
        ops.setKv('after_recovery', { ok: true });
        return 'committed';
      });
      expect(result).toBe('committed');
      expect(ops.getKv('after_recovery')).toEqual({ ok: true });
    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('commits recordWorkerApproval atomically and rolls back DB + skips SSE when tx fails', () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-approval-tx-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'approval-tx-test' });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    const broadcast = vi.spyOn(sse, 'broadcast');
    const onNotify = vi.fn();
    try {
      const task = makeTask('task-apr-1', 'run-apr-1', 'running');
      tasks.insertTask(task);
      tasks.insertRun(makeRun('run-apr-1', task.id, 'running'));

      const fakeAlwaysOn = {
        enqueueOutbox: vi.fn(() => {
          throw new Error('simulated outbox failure');
        }),
      } as unknown as Parameters<typeof recordWorkerApproval>[0]['alwaysOn'];

      expect(() =>
        recordWorkerApproval(
          { ops, tasks, sse, artifactsDir: config.artifactsDir, alwaysOn: fakeAlwaysOn, onNotify },
          task,
          'run-apr-1',
          {
            type: 'approval_needed',
            approvalId: 'apr-fail-1',
            actionKind: 'shell_exec',
            summary: 'Run rm -rf /tmp/x',
            payloadPreview: 'rm -rf /tmp/x',
          },
          [],
        ),
      ).toThrow('simulated outbox failure');

      // Entire transaction must have rolled back: task/run still running, no approval row, no SSE/notify
      expect(tasks.getTask(task.id)?.status).toBe('running');
      expect(tasks.listRunsByTask(task.id)[0]?.status).toBe('running');
      expect(ops.getPendingApprovalKind('apr-fail-1')).toBeNull();
      expect(broadcast).not.toHaveBeenCalled();
      expect(onNotify).not.toHaveBeenCalled();
    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('prevents supersedeAndRerunTask from regressing active_run_id under concurrent preemption and guards terminal finishRun', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-cas-invariant-'));
    const tx = new TransactionManager(join(home, 'test.db'));
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    try {
      const task = makeTask('task-cas-1', 'run-0', 'running');
      tasks.insertTask(task);
      tasks.insertRun(makeRun('run-0', task.id, 'running'));

      // 1. finishRun terminal-state guard
      expect(tasks.finishRun('run-0', 'succeeded', 'done', null)).toBe(true);
      expect(tasks.finishRun('run-0', 'cancelled', null, 'late cancel')).toBe(false);
      expect(tasks.listRunsByTask(task.id)[0]).toMatchObject({ status: 'succeeded', summary: 'done' });

      // Prepare a fresh running run for concurrent supersede test
      tasks.insertRun(makeRun('run-1', task.id, 'running'));
      tasks.updateTaskStatus(task.id, 'running', 'run-1');

      const pauseCancelA = Promise.withResolvers<void>();
      const cancelAEntered = Promise.withResolvers<void>();
      const startedRunIds: string[] = [];

      let cancelCallCount = 0;
      const deps = {
        tasks,
        ops,
        sse,
        cancelTask: async () => {
          cancelCallCount += 1;
          if (cancelCallCount === 1) {
            cancelAEntered.resolve();
            await pauseCancelA.promise;
          }
        },
        startRun: async (_t: Task, runId: string) => {
          startedRunIds.push(runId);
        },
      };

      // Launch supersede A (claims runA, then pauses inside cancelTask)
      const promiseA = supersedeAndRerunTask(deps, task.id, 'instruction A');
      await cancelAEntered.promise;
      const runA = tasks.getTask(task.id)!.activeRunId!;
      expect(runA).not.toBe('run-1');

      // Launch supersede B while A is still awaiting cancelTask; B claims runB and starts runB
      const resB = await supersedeAndRerunTask(deps, task.id, 'instruction B');
      expect(resB).not.toBeNull();
      const runB = resB!.runId;
      expect(tasks.getTask(task.id)?.activeRunId).toBe(runB);

      // Resume A: its CAS updateTaskStatusIfActiveRun must return false and abort startRun
      pauseCancelA.resolve();
      const resA = await promiseA;
      expect(resA).toBeNull();
      expect(tasks.getTask(task.id)?.activeRunId).toBe(runB);
      expect(startedRunIds).toEqual([runB]);
    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('forbids WorkerSlotScheduler.release(taskId, undefined) from evicting an active run slot', () => {
    const slots = new WorkerSlotScheduler(2, 1);
    expect(slots.tryAcquire('task-1', 'run-1', 'human')).toBe('regular');
    slots.release('task-1', undefined);
    expect(slots.isActive('task-1')).toBe(true);
    slots.release('task-1', 'run-wrong');
    expect(slots.isActive('task-1')).toBe(true);
    slots.release('task-1', 'run-1');
    expect(slots.isActive('task-1')).toBe(false);
  });

  it('serializes concurrent RunManager startRun preemptions per task without tearing state or leaking slots', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-gate-invariant-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'gate-test', PEGAS_MAX_CONCURRENT_WORKERS: '2' });
    const tx = new TransactionManager(config.dbPath);
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();

    const finishHandles = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    const cancelledByAdapter: string[] = [];

    executors.register({
      id: 'mock',
      async healthCheck() {
        await new Promise((r) => setTimeout(r, 10));
        return { ok: true };
      },
      async startRun(req) {
        await new Promise((r) => setTimeout(r, 15));
        const done = Promise.withResolvers<void>();
        finishHandles.set(req.runId, done);
        let cancelled = false;
        return {
          pgid: null,
          async *events() {
            await done.promise;
            if (!cancelled) {
              yield { type: 'completed', summary: `Completed ${req.runId}` };
            }
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {
            cancelled = true;
            cancelledByAdapter.push(req.runId);
            await new Promise((r) => setTimeout(r, 10));
            done.resolve();
          },
        };
      },
    });

    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });
    try {
      const task = makeTask('task-gate-1', 'run-1', 'running');
      tasks.insertTask(task);

      // Start run-1, wait until it has an active handle
      await runManager.startRun(task, 'run-1', 'first');
      await vi.waitFor(() => expect(runManager.hasActiveHandle(task.id)).toBe(true));

      // Fire concurrent preemptions run-2 and run-3 simultaneously
      tasks.updateTaskStatus(task.id, 'running', 'run-3');
      const taskLatest = tasks.getTask(task.id)!;
      await Promise.all([
        runManager.startRun(taskLatest, 'run-2', 'second'),
        runManager.startRun(taskLatest, 'run-3', 'third'),
      ]);

      // run-3 must hold the sole active handle; finish run-3 and verify clean shutdown
      await vi.waitFor(() => expect(finishHandles.has('run-3')).toBe(true));
      finishHandles.get('run-3')!.resolve();

      await vi.waitFor(() => {
        expect(runManager.activeCount()).toBe(0);
        expect(runManager.getSlotStatus()).toMatchObject({ activeRegular: 0, activeHumanEmergency: 0 });
      });
      expect(cancelledByAdapter).toContain('run-1');
      expect(tasks.getTask(task.id)?.status).toBe('completed');
    } finally {
      for (const h of finishHandles.values()) h.resolve();
      await vi.waitFor(() => expect(runManager.activeCount()).toBe(0));
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not resurrect a cancelled task when supersedeAndRerunTask interleaves with concurrent cancel', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-cancel-resurrect-'));
    const tx = new TransactionManager(join(home, 'test.db'));
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    try {
      const task = makeTask('task-cancel-race', 'run-orig', 'running');
      tasks.insertTask(task);
      tasks.insertRun(makeRun('run-orig', task.id, 'running'));

      const cancelEntered = Promise.withResolvers<void>();
      const resumeCancel = Promise.withResolvers<void>();
      const startedRunIds: string[] = [];

      const deps = {
        tasks,
        ops,
        sse,
        cancelTask: async () => {
          cancelEntered.resolve();
          await resumeCancel.promise;
        },
        startRun: async (_t: Task, runId: string) => {
          startedRunIds.push(runId);
        },
      };

      const supersedePromise = supersedeAndRerunTask(deps, task.id, 'new follow-up');
      await cancelEntered.promise;
      const claimedRunId = tasks.getTask(task.id)!.activeRunId!;
      expect(claimedRunId).not.toBe('run-orig');

      // Concurrent user cancel transitions task to terminal 'cancelled' while active_run_id is still claimedRunId
      tasks.updateTaskStatus(task.id, 'cancelled');
      expect(tasks.getTask(task.id)?.status).toBe('cancelled');
      expect(tasks.getTask(task.id)?.activeRunId).toBe(claimedRunId);

      // Resume supersedeAndRerunTask: updateTaskStatusIfActiveRun must reject terminal status and abort startRun
      resumeCancel.resolve();
      const result = await supersedePromise;
      expect(result).toBeNull();
      expect(startedRunIds).toEqual([]);
      expect(tasks.getTask(task.id)?.status).toBe('cancelled');
    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('finds orphan tasks even when an older queued run exists', () => {
    const tx = new TransactionManager(':memory:');
    try {
      const tasks = new TaskRepository(tx, new PrivacyMasker());
      tasks.insertTask(makeTask('orphan', 'missing'));
      tasks.insertRun(makeRun('older', 'orphan', 'queued'));
      expect(tasks.listOrphanActiveTasks().map((task) => task.id)).toEqual(['orphan']);
    } finally {
      tx.close();
    }
  });

  it('boots twice with a missing active run and records one retryable failure', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-orphan-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'local-test' });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    try {
      tasks.insertTask(makeTask('dangling', 'missing-run'));
      tasks.insertTask(makeTask('never-persisted', null));
      for (let boot = 0; boot < 2; boot += 1) {
        const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
          env: { ...process.env, PEGAS_HOME: home, PEGAS_API_TOKEN: 'local-test', PEGAS_HOST: '127.0.0.1', PEGAS_PORT: '0' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const exited = once(child, 'exit');
        let output = '';
        child.stdout.on('data', (chunk) => { output += String(chunk); });
        child.stderr.on('data', (chunk) => { output += String(chunk); });
        try {
          await vi.waitFor(() => expect(output).toContain('listening'), { timeout: 3000 });
        } finally {
          child.kill('SIGTERM');
          expect(await exited).toEqual([0, null]);
        }
      }
      expect(tasks.getTask('dangling')).toMatchObject({ status: 'failed', activeRunId: 'missing-run' });
      expect(tasks.listTaskEventsPage('dangling', 10).events).toMatchObject([
        { kind: 'run_failed', runId: null, metadata: { interruptedRunId: 'missing-run' } },
      ]);
      const retryId = tasks.getTask('never-persisted')?.activeRunId;
      expect(tasks.getTask('never-persisted')?.status).toBe('failed');
      expect(tasks.getRun(retryId!)).toMatchObject({ status: 'failed' });
    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('stops granting queued slots during shutdown', () => {
    const slots = new WorkerSlotScheduler(1, 0);
    const onGranted = vi.fn();
    expect(slots.tryAcquire('busy', 'busy-run', 'human')).toBe('regular');
    slots.enqueue('waiting', 'waiting-run', 'human', onGranted);
    slots.stop();
    slots.release('busy', 'busy-run');
    expect(onGranted).not.toHaveBeenCalled();
    expect(slots.tryAcquire('new', 'new-run', 'human')).toBeNull();
  });

  it('treats duplicate durableQueue startRun with the same runId as idempotent without self-cancellation', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-durable-idem-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'durable-idem-test', PEGAS_MAX_CONCURRENT_WORKERS: '2' });
    const tx = new TransactionManager(config.dbPath);
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();

    const finishRun = Promise.withResolvers<void>();
    const healthCheckEntered = Promise.withResolvers<void>();
    const releaseHealthCheck = Promise.withResolvers<void>();
    let adapterStartCount = 0;
    const cancelledByAdapter: string[] = [];

    executors.register({
      id: 'mock',
      async healthCheck() {
        healthCheckEntered.resolve();
        await releaseHealthCheck.promise;
        return { ok: true };
      },
      async startRun(req) {
        adapterStartCount += 1;
        let cancelled = false;
        return {
          pgid: null,
          async *events() {
            await finishRun.promise;
            if (!cancelled) {
              yield { type: 'completed', summary: `Completed ${req.runId}` };
            }
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {
            cancelled = true;
            cancelledByAdapter.push(req.runId);
            finishRun.resolve();
          },
        };
      },
    });

    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });
    try {
      const task = makeTask('task-durable-1', 'run-dup-1', 'queued');
      tasks.insertTask(task);
      tasks.insertRun({ ...makeRun('run-dup-1', task.id, 'queued'), triggerKind: 'resume_child' });
      ops.setKv('resume.payload.run-dup-1', { resumeNote: 'resume' });

      // Fire first durableQueue startRun; it acquires slot immediately (before #activeRunIds or while in healthCheck)
      const firstPromise = runManager.startRun(task, 'run-dup-1', 'resume', undefined, 'human', { durableQueue: true, triggerKind: 'resume_child' });
      await healthCheckEntered.promise;
      expect(ops.getKv('resume.payload.run-dup-1')).toBeNull();

      // Second durableQueue startRun with the same runId must short-circuit idempotently and NOT cancel run-dup-1
      await runManager.startRun(task, 'run-dup-1', 'resume', undefined, 'human', { durableQueue: true });

      releaseHealthCheck.resolve();
      await firstPromise;
      finishRun.resolve();

      await vi.waitFor(() => {
        expect(runManager.activeCount()).toBe(0);
        expect(tasks.getTask(task.id)?.status).toBe('completed');
      });
      expect(adapterStartCount).toBe(1);
      expect(cancelledByAdapter).toEqual([]);
    } finally {
      releaseHealthCheck.resolve();
      finishRun.resolve();
      await vi.waitFor(() => expect(runManager.activeCount()).toBe(0));
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
