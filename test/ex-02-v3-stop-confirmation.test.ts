import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Task } from '@pegas/contracts';
import { TaskSchema } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { WorkerStopUnconfirmedError } from '../server/src/domain/errors.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SleepGuard } from '../server/src/executor/caffeinate.js';
import { PortAllocator } from '../server/src/executor/port-allocator.js';
import { processGroupExists } from '../server/src/executor/process-group.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunFlights } from '../server/src/executor/run-flights.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

it.skipIf(process.platform === 'win32').each(['startup audit failure', 'cancel during launch', 'replace during launch'])('keeps the only slot until an uncertain Worker exit is confirmed (%s)', async scenario => {
  const home = await mkdtemp(join(tmpdir(), 'pegas-pi-start-failure-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1', PEGAS_MAX_WORKERS: '1' });
  const tx = new TransactionManager(config.dbPath);
  const ops = new OpsRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const executors = new ExecutorRegistry();
  const ports = new PortAllocator(3100, 3101);
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir);
  const sleep = new SleepGuard();
  const acquireSleep = vi.spyOn(sleep, 'acquire').mockImplementation(() => {});
  const releaseSleep = vi.spyOn(sleep, 'release').mockImplementation(() => {});
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  const exited = once(worker, 'exit');
  const teardown = Promise.withResolvers<void>();
  const launchReached = Promise.withResolvers<void>();
  const launchReady = Promise.withResolvers<void>();
  const stop = vi.fn(async () => {
    if (processGroupExists(worker.pid!)) throw new WorkerStopUnconfirmedError();
  });
  const started = vi.fn();
  executors.register({
    id: 'pi',
    async healthCheck() { return { ok: true }; },
    async startRun({ runId }) {
      started(runId);
      if (runId === 'run-a') {
        launchReached.resolve();
        if (scenario !== 'startup audit failure') await launchReady.promise;
      }
      return { pgid: runId === 'run-a' ? worker.pid! : null, requiresStopConfirmation: true,
        cancel: runId === 'run-a' ? stop : async () => { teardown.resolve(); },
        async steer() {}, async resolveApproval() {}, async *events() { await teardown.promise; } };
    },
  });
  const runManager = new RunManager({
    stores: { projects: new ProjectRepository(tx), tasks, ops },
    runtime: { config, executors, bridge },
    workspace: { ports },
    control: { sse: new SseHub(), sleepGuard: sleep },
  });
  try {
    await once(worker, 'spawn');
    await mkdir(config.tmpDir, { recursive: true });
    if (scenario === 'startup audit failure') {
      tx.db.exec(`CREATE TRIGGER fail_start BEFORE INSERT ON run_audit_entries
        WHEN NEW.run_id = 'run-a' AND NEW.entry_type = 'run_start'
        BEGIN SELECT RAISE(ABORT, 'fixture start audit failure'); END;`);
    }
    const now = new Date().toISOString();
    const createTask = (id: string) => {
      const task = TaskSchema.parse({ id, title: id, intent: id, clarifiedGoal: id, workspaceMode: { kind: 'none' }, activeRunId: `run-${id}`, executorId: 'pi',
        status: 'queued', projectId: null, mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now });
      tasks.insertTask(task);
      return task;
    };
    const a = createTask('a');
    const b = createTask('b');
    const launching = runManager.startRun(a, 'run-a', undefined, undefined, 'background');
    await launchReached.promise;
    if (scenario !== 'startup audit failure') {
      const cancelling = (scenario === 'replace during launch'
        ? runManager.supersedeAndRerun(a.id, 'New instruction', [], 'run-a')
        : runManager.cancel(a.id)).catch(error => error);
      await new Promise<void>(resolve => setImmediate(resolve));
      try {
        await runManager.startRun(b, 'run-b', undefined, undefined, 'background');
        expect(tasks.getRun('run-b')?.status).toBe('queued');
      } finally {
        launchReady.resolve();
        await launching;
      }
      expect(await cancelling).toBeInstanceOf(WorkerStopUnconfirmedError);
    } else {
      await launching;
      await runManager.startRun(b, 'run-b', undefined, undefined, 'background');
    }
    expect(stop).toHaveBeenCalled();
    expect(processGroupExists(worker.pid!)).toBe(true);
    expect(tasks.getRun('run-a')).toMatchObject({ status: 'running', pgid: worker.pid });
    expect(tasks.getRun('run-b')?.status).toBe('queued');
    expect(started.mock.calls).toEqual([['run-a']]);
    expect(acquireSleep).toHaveBeenCalledOnce();
    expect(releaseSleep).not.toHaveBeenCalled();
    expect(() => ports.allocatePair()).toThrow('exhausted available ports');
    await expect(stat(join(config.tmpDir, 'cap-run-a.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(runManager.getSlotStatus()).toMatchObject({ activeRegular: 1, queuedBackground: 1 });
    worker.kill('SIGTERM');
    await exited;
    await runManager.cancel(a.id, 'cancelled', { expectedRunId: 'run-a' });
    await vi.waitFor(() => expect(tasks.getRun('run-b')?.status).toBe('running'));
    expect(tasks.getRun('run-a')?.status).toBe('cancelled');
    expect(started.mock.calls).toEqual([['run-a'], ['run-b']]);
    expect(releaseSleep).toHaveBeenCalledOnce();
  } finally {
    worker.kill('SIGTERM');
    await exited;
    await runManager.cancelAllActive();
    await bridge.close();
    teardown.resolve();
    tx.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('releases a stopped Run when confirmation arrives before the consumer reports its earlier failure', async () => {
  const flights = new RunFlights();
  const exit = Promise.withResolvers<void>();
  const release = vi.fn();
  await flights.start('task-a', 'run-a', async (flight) => { flight.consuming = exit.promise; });
  flights.confirmStopped('run-a');
  await flights.finishConsumption('run-a', true, undefined, release);
  expect(release).toHaveBeenCalledOnce();
  exit.resolve();
});

it.each([false, true])('holds an unconfirmed Pi Run until retry (superseded: %s)', async (superseded) => {
  const home = await mkdtemp(join(tmpdir(), 'pegas-pi-stop-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1', PEGAS_MAX_WORKERS: '1' });
  const tx = new TransactionManager(config.dbPath);
  const ops = new OpsRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const projects = new ProjectRepository(tx);
  const executors = new ExecutorRegistry();
  const sse = new SseHub();
  const started = new Set<string>();
  const unconfirmed = Promise.withResolvers<void>();
  let stopped = false;
  executors.register({
    id: 'pi',
    async healthCheck() { return { ok: true }; },
    async startRun({ taskId, runId }) {
      started.add(runId);
      const consumes = Promise.withResolvers<void>();
      const requiresProof = tasks.getTask(taskId!)?.title === '持有原槽位';
      return {
        pgid: null,
        requiresStopConfirmation: true,
        async cancel() {
          if (requiresProof && !stopped) {
            unconfirmed.resolve();
            throw new WorkerStopUnconfirmedError();
          }
          consumes.resolve();
        },
        async steer() {},
        async resolveApproval() {},
        async *events() {
          if (requiresProof) {
            await unconfirmed.promise;
            throw new WorkerStopUnconfirmedError();
          }
          await consumes.promise;
        },
      };
    },
  });
  const runManager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config, executors },
    control: { sse },
  });
  const { server } = createApiServer({ config, tx, tasks, ops, projects, executors, sse, runManager });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const send = async (body: Record<string, unknown>) => {
      const response = await fetch(endpoint + '/v1/messages', {
        method: 'POST', headers: { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, clientMessageId: randomUUID() }), signal: AbortSignal.timeout(3000),
      });
      expect(response.ok).toBe(true);
      return response.json() as Promise<{ task: Task; reply: string }>;
    };
    const a = (await send({ text: '持有原槽位', mode: 'task' })).task;
    const b = (await send({ text: '持续运行', mode: 'task' })).task;
    const c = (await send({ text: '等待槽位', mode: 'task' })).task;
    await vi.waitFor(() => expect(started.size).toBe(2));
    expect(tasks.getRun(c.activeRunId!)?.status).toBe('queued');

    if (superseded) {
      const replacement = await send({ text: '中止后重新核对', taskId: a.id, deliveryIntent: 'supersede' });
      expect(replacement.task.activeRunId).not.toBe(a.activeRunId);
      await vi.waitFor(() => expect(tasks.getRun(replacement.task.activeRunId!)?.status).toBe('failed'));
    } else {
      const beforeConfirmation = await send({ text: '/cancel ' + a.id });
      expect(beforeConfirmation.reply).toMatch(/尚未确认执行进程退出/);
    }
    await vi.waitFor(() => expect(tasks.listAuditByTask(a.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ entryType: 'progress_note', summary: expect.stringContaining('尚未确认执行进程退出') }),
    ])));
    expect(tasks.getRun(a.activeRunId!)?.status).toBe('running');
    expect(tasks.getRun(b.activeRunId!)?.status).toBe('running');
    expect(started.has(c.activeRunId!)).toBe(false);
    expect(runManager.getSlotStatus()).toMatchObject({ activeRegular: 1, activeHumanEmergency: 1, queuedHuman: 1 });

    stopped = true;
    const afterConfirmation = await send({ text: '/cancel ' + a.id });
    expect(afterConfirmation.reply).toMatch(/已停止任务/);
    await vi.waitFor(() => expect(started.has(c.activeRunId!)).toBe(true));
    expect(tasks.getRun(a.activeRunId!)?.status).toBe('cancelled');
    if (superseded) expect(tasks.getTask(a.id)?.status).toBe('failed');
    expect(tasks.getRun(b.activeRunId!)?.status).toBe('running');
    expect(tasks.completeActiveRun(b.id, b.activeRunId!, '交付已提交。', new Date().toISOString())).toBe(true);
    expect((await send({ text: '/cancel ' + b.id })).reply).toContain('无需停止');
    expect(tasks.getTask(b.id)?.status).toBe('completed');
    expect(tasks.getRun(b.activeRunId!)?.status).toBe('succeeded');
  } finally {
    stopped = true;
    await runManager.cancelAllActive();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    await rm(home, { recursive: true, force: true });
  }
});
