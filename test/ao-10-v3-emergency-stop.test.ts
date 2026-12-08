import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskSchema } from '../packages/contracts/src/index.js';
import { sendEmergencyControl } from '../desktop/src/browser-setup.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { routeTelegramUpdate } from '../server/src/channels/telegram/routing.js';
import { loadConfig } from '../server/src/config.js';
import { EmergencyStop, readEmergencyStop, restoreEmergencyStop } from '../server/src/domain/emergency-stop.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { processGroupExists } from '../server/src/executor/process-group.js';
import { projectCommandTicketKey } from '../server/src/executor/project-command-approval.js';
import { recordWorkerApproval } from '../server/src/executor/run-approval.js';
import { WorkerSlotScheduler } from '../server/src/executor/slot-scheduler.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { cuaActionKey } from '../server/src/mcp/cua-receipt.js';
import { CuaDaemon, cuaControl } from '../server/src/mcp/cua-daemon.js';
import { CuaService, cuaLeaseKey } from '../server/src/mcp/cua-service.js';
import { ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { parseExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { queueParkedResume } from '../server/src/scheduler/approval-resume.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'pegas-emergency-'));
  dirs.push(home);
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: 'test-api-token' });
  const db = new TransactionManager(config.dbPath);
  const ops = new OpsRepository(db);
  const tasks = new TaskRepository(db, new PrivacyMasker());
  const sse = new SseHub();
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir);
  const now = new Date().toISOString();
  const makeTask = (id: string) => TaskSchema.parse({
    id, title: id, intent: id, clarifiedGoal: id, projectId: null, workspaceMode: { kind: 'none' },
    status: 'queued', executorId: 'pi', activeRunId: `run-${id}`, mergedAt: null, reopenedCount: 0,
    upstreamTaskIds: [], createdAt: now, updatedAt: now,
  });
  const a = makeTask('a');
  const b = makeTask('b');
  for (const task of [a, b]) {
    tasks.insertTask(task);
    tasks.writeAheadQueuedRun(task, task.activeRunId!);
  }
  expect(tasks.claimQueuedRun(a.id, a.activeRunId!)).toBe(true);
  const runs = {
    pauseForEmergencyStop: vi.fn(() => [{ taskId: a.id, runId: a.activeRunId! }]),
    stopEmergencyRuns: vi.fn().mockResolvedValue(undefined),
    releaseEmergencyRuns: vi.fn(),
    resumeAfterEmergencyStop: vi.fn(),
  };
  const restoreQueue = vi.fn();
  const deps = { config, ops, tasks, sse, bridge, runs, restoreQueue };
  return { db, home, a, b, deps };
}

describe('AO-10 emergency stop', () => {
  it.skipIf(process.platform !== 'darwin' || !process.env.PEGAS_TEST_CUA_APP)(
    'recovers an authenticated signed orphan through desktop recheck and keeps the queue paused until resume', async () => {
      const { db, home, b, deps } = await fixture();
      const directory = await mkdtemp('/tmp/pegas-cua-');
      const app = await realpath(process.env.PEGAS_TEST_CUA_APP!);
      const driver = new CuaDaemon(directory, app);
      const formerServer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      const serverExit = once(formerServer, 'exit');
      let proxy: Awaited<ReturnType<CuaDaemon['start']>> | undefined;
      try {
        await once(formerServer, 'spawn');
        const record = { token: 'orphan-test-lease', runId: 'prior-cua', serverPid: formerServer.pid!,
          directory, group: 0, manifestHash: '', proxy: 0 };
        proxy = await driver.start('com.apple.calculator', false, AbortSignal.timeout(4500),
          (group, manifestHash) => {
            Object.assign(record, { group, manifestHash });
            deps.ops.setKv(cuaLeaseKey, record);
          }, pid => {
            record.proxy = pid;
            deps.ops.setKv(cuaLeaseKey, record);
          });
        await proxy.start();
        await proxy.close();
        const cua = new CuaService(deps.ops, true, dir => new CuaDaemon(dir, app));
        deps.bridge.setExternalMcp(new ExternalMcpManager(undefined, undefined, cua), parseExternalMcpRegistry('{}'));
        expect(restoreEmergencyStop(deps.ops, deps.tasks, cua.processGroups())?.phase).toBe('stop_failed');
        const emergency = new EmergencyStop(deps);
        const desktopKey = 'signed-orphan-desktop-fixture';
        deps.bridge.setEmergencyControl(desktopKey, (action, signal) => {
          if (action === 'status') return emergency.status();
          if (action === 'stop') return emergency.stop();
          return emergency.resumeWhenVerifiedFromDesktop(signal, () => {});
        });
        await deps.bridge.start();
        await expect(sendEmergencyControl(deps.config.bridgeSocketPath, desktopKey, 'resume')).rejects.toThrow('未完成核验');
        expect(processGroupExists(record.group)).toBe(true);
        formerServer.kill('SIGTERM');
        await serverExit;

        deps.ops.setKv(cuaLeaseKey, { ...record, manifestHash: '0'.repeat(64) });
        await expect(sendEmergencyControl(deps.config.bridgeSocketPath, desktopKey, 'resume')).rejects.toThrow('未完成核验');
        expect(processGroupExists(record.group)).toBe(true);
        expect(deps.restoreQueue).not.toHaveBeenCalled();
        deps.ops.setKv(cuaLeaseKey, record);
        await expect(sendEmergencyControl(deps.config.bridgeSocketPath, deps.config.apiToken, 'resume')).rejects.toThrow('local desktop capability');
        expect(processGroupExists(record.group)).toBe(true);
        await cuaControl(driver.socket, 'revoke_authorization', AbortSignal.timeout(1500), { all: true });
        await Promise.all([emergency.recheckFromDesktop(), emergency.recheckFromDesktop()]);
        expect(processGroupExists(record.group)).toBe(false);
        expect(processGroupExists(record.proxy)).toBe(false);
        expect(deps.ops.getKv(cuaLeaseKey)).toBeNull();
        expect(emergency.status().phase).toBe('stopped');
        expect(deps.bridge.toolsPaused).toBe(true);
        expect(deps.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
        expect(deps.restoreQueue).not.toHaveBeenCalled();
        const saved = await sendEmergencyControl(deps.config.bridgeSocketPath, desktopKey, 'resume');
        const replay = await sendEmergencyControl(deps.config.bridgeSocketPath, desktopKey, 'resume');
        expect(saved.phase).toBe('running');
        expect(replay.phase).toBe('running');
        expect(deps.restoreQueue).toHaveBeenCalledOnce();
      } finally {
        if (formerServer.exitCode === null && formerServer.signalCode === null) formerServer.kill('SIGTERM');
        await serverExit;
        try { await Promise.all([driver.stop(), proxy?.close(), deps.bridge.close()]); } finally {
          db.close();
          await rm(directory, { recursive: true, force: true });
        }
      }
    }, 15_000);

  it.skipIf(process.platform === 'win32')('pauses startup with an orphaned tool and no surviving Worker', async () => {
    const { db, b, deps } = await fixture();
    const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const ended = once(tool, 'exit');
    try {
      await once(tool, 'spawn');
      expect(restoreEmergencyStop(deps.ops, deps.tasks, [tool.pid])).toMatchObject({
        phase: 'stop_failed', affected: [], groupProof: { groups: [tool.pid], complete: true, toolGroupsComplete: true },
      });
      const emergency = new EmergencyStop(deps);
      expect(deps.bridge.toolsPaused).toBe(true);
      await expect(emergency.recheckFromDesktop()).rejects.toThrow('未完成核验');
      expect(deps.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
      expect(deps.restoreQueue).not.toHaveBeenCalled();
      tool.kill('SIGTERM');
      await ended;
      await emergency.recheckFromDesktop();
      expect(emergency.status().phase).toBe('stopped');
      expect(deps.restoreQueue).not.toHaveBeenCalled();
      expect(emergency.resumeFromDesktop().phase).toBe('running');
      expect(deps.restoreQueue).toHaveBeenCalledOnce();
    } finally {
      tool.kill('SIGTERM');
      await ended;
      db.close();
    }
  });

  it.skipIf(process.platform === 'win32')('holds startup dispatch until a saved process group is proven gone', async () => {
    const { db, a, b, deps } = await fixture();
    const previous = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const ended = once(previous, 'exit');
    try {
      await once(previous, 'spawn');
      deps.tasks.insertRun({ ...deps.tasks.getRun(a.activeRunId!)!, pgid: previous.pid! });
      const kill = vi.spyOn(process, 'kill');
      try {
        const saved = restoreEmergencyStop(deps.ops, deps.tasks);
        expect(saved).toMatchObject({ phase: 'stop_failed', groupProof: { groups: [previous.pid], complete: true } });
        expect(kill.mock.calls).toEqual([[-previous.pid!, 0]]);
      } finally {
        kill.mockRestore();
      }
      const stop = new EmergencyStop(deps);
      expect(deps.bridge.toolsPaused).toBe(true);
      await expect(stop.recheckFromDesktop()).rejects.toThrow(/未完成核验/);
      expect(deps.tasks.getRun(a.activeRunId!)?.status).toBe('running');
      expect(deps.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
      previous.kill('SIGTERM');
      await ended;
      await stop.recheckFromDesktop();
      expect(stop.resumeFromDesktop().phase).toBe('running');
      expect(deps.tasks.getRun(a.activeRunId!)?.status).toBe('failed');
      expect(deps.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
      expect(deps.restoreQueue).toHaveBeenCalledOnce();
    } finally {
      previous.kill('SIGTERM');
      await ended;
      db.close();
    }
  });

  it.skipIf(process.platform === 'win32').each(['pending', 'decided', 'cancelled'] as const)(
    'holds startup dispatch for an old parked Worker (%s)', async decision => {
      const { db, a, b, deps } = await fixture();
      const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      const ended = once(worker, 'exit');
      const oldRunId = a.activeRunId!;
      const workspaceKey = `run.workspace.${oldRunId}`;
      let activeRunId = oldRunId;
      let activeStatus = 'waiting_approval';
      try {
        await once(worker, 'spawn');
        deps.tasks.insertRun({ ...deps.tasks.getRun(oldRunId)!, pgid: worker.pid! });
        if (decision !== 'pending') deps.ops.setKv(workspaceKey, { stopped: false });
        recordWorkerApproval({ ...deps, artifactsDir: deps.config.artifactsDir }, a, oldRunId,
          { type: 'approval_needed', approvalId: 'parked-card', actionKind: 'edit_file', summary: 'Check edit', payloadPreview: '{}' }, []);
        if (decision === 'decided') {
          activeRunId = deps.ops.inTransaction(() => queueParkedResume(deps, a, deps.tasks.getRun(oldRunId)!,
            { kind: 'approval', resumeNote: 'Keep going' }).run.id);
          activeStatus = 'queued';
        } else if (decision === 'cancelled') {
          deps.tasks.finishRun(oldRunId, 'cancelled', null, null);
          deps.tasks.updateTaskStatus(a.id, 'cancelled');
          activeStatus = 'cancelled';
        }
        const restart = new TransactionManager(deps.config.dbPath);
        try {
          const recovered = { ...deps, ops: new OpsRepository(restart), tasks: new TaskRepository(restart, new PrivacyMasker()) };
          const kill = vi.spyOn(process, 'kill');
          try {
            expect(restoreEmergencyStop(recovered.ops, recovered.tasks)).toMatchObject({
              phase: 'stop_failed', affected: [{ taskId: a.id, runId: oldRunId, pgid: worker.pid }],
              groupProof: { groups: [worker.pid], complete: true },
            });
            expect(kill.mock.calls).toEqual([[-worker.pid!, 0]]);
          } finally { kill.mockRestore(); }
          const stop = new EmergencyStop(recovered);
          expect(recovered.bridge.toolsPaused).toBe(true);
          expect(() => stop.resumeFromDesktop()).toThrow('未完成核验');
          await expect(stop.recheckFromDesktop()).rejects.toThrow('未完成核验');
          expect(recovered.restoreQueue).not.toHaveBeenCalled();
          expect(recovered.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
          worker.kill('SIGTERM');
          await ended;
          await stop.recheckFromDesktop();
          expect(recovered.restoreQueue).not.toHaveBeenCalled();
          expect(stop.resumeFromDesktop().phase).toBe('running');
          expect(recovered.tasks.getRun(activeRunId)?.status).toBe(activeStatus);
          expect(recovered.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
          expect(recovered.ops.getKv(workspaceKey)).toEqual(decision === 'pending' ? null : { stopped: true });
          expect(recovered.restoreQueue).toHaveBeenCalledOnce();
        } finally { restart.close(); }
      } finally {
        worker.kill('SIGTERM');
        await ended;
        db.close();
      }
    },
  );

  it.skipIf(process.platform === 'win32')('skips a parked Worker with durable exit confirmation', async () => {
    const { db, a, deps } = await fixture();
    const runId = a.activeRunId!;
    const pgid = process.pid + 1;
    deps.tasks.insertRun({ ...deps.tasks.getRun(runId)!, pgid });
    deps.tasks.finishRun(runId, 'waiting_approval', null, null);
    deps.tasks.updateTaskStatus(a.id, 'waiting_approval');
    deps.ops.setKv(`run.workspace.${runId}`, { stopped: true });
    const kill = vi.spyOn(process, 'kill');
    try {
      expect(deps.tasks.getRun(runId)).toMatchObject({ status: 'waiting_approval', pgid });
      expect(restoreEmergencyStop(deps.ops, deps.tasks)).toBeNull();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      db.close();
    }
  });

  it('pauses before teardown, holds unconfirmed slots and preserves the queued Run through restart', async () => {
    const { db, a, b, deps } = await fixture();
    let confirm!: () => void;
    deps.runs.stopEmergencyRuns.mockImplementation(() => new Promise<void>(resolve => { confirm = resolve; }));
    const stop = new EmergencyStop(deps);
    try {
      expect(stop.stop('web-command').phase).toBe('stopping');
      expect(deps.bridge.toolsPaused).toBe(true);
      expect(readEmergencyStop(deps.ops)?.phase).toBe('stopping');
      expect(deps.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
      expect(deps.runs.releaseEmergencyRuns).not.toHaveBeenCalled();
      expect(() => stop.resumeFromDesktop()).toThrow('正在确认');
      confirm();
      await stop.whenIdle();
      expect(stop.status().phase).toBe('stopped');
      expect(deps.tasks.getTask(a.id)?.interruptedRunId).toBe(a.activeRunId);
      expect(deps.tasks.listTasks().find(task => task.id === a.id)?.interruptedRunId).toBe(a.activeRunId);
      expect(deps.tasks.listConversationTimeline().filter(ev => ev.runId === a.activeRunId && (ev.kind === 'assistant_reply' && ev.metadata.runOutcome === 'stopped'))).toHaveLength(1);
      expect(deps.tasks.getRun(a.activeRunId!)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('全局急停') });
      expect(deps.runs.releaseEmergencyRuns).toHaveBeenCalledOnce();

      const restartDb = new TransactionManager(deps.config.dbPath);
      try {
        const restarted = new EmergencyStop({ ...deps, ops: new OpsRepository(restartDb) });
        expect(restarted.status().phase).toBe('stopped');
        expect(deps.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
        expect(restarted.resumeFromDesktop().phase).toBe('running');
        expect(restarted.stop('web-command').phase).toBe('running');
        expect(deps.restoreQueue).toHaveBeenCalledOnce();
      } finally { restartDb.close(); }
    } finally { db.close(); }
  });

  it.each(['desktop disconnected', 'newer stop'] as const)('keeps the queue paused when recovery is superseded (%s)', async cause => {
    const { deps, db } = await fixture();
    deps.runs.pauseForEmergencyStop.mockReturnValue([]);
    deps.runs.stopEmergencyRuns.mockRejectedValue(new Error('Fixture requires desktop verification.'));
    try {
      const first = new EmergencyStop(deps);
      first.stop();
      await first.whenIdle();
      const restarted = new EmergencyStop(deps);
      const verification = Promise.withResolvers<void>();
      vi.spyOn(deps.bridge, 'confirmStoppedForRecovery').mockReturnValue(verification.promise);
      const connection = new AbortController();
      const resume = restarted.resumeWhenVerifiedFromDesktop(connection.signal, () => {});
      const refused = expect(resume).rejects.toThrow(cause === 'desktop disconnected' ? /desktop disconnected/ : /新的急停指令/);
      if (cause === 'desktop disconnected') connection.abort(new Error(cause));
      else restarted.stop();
      verification.resolve();
      await refused;
      expect(restarted.status().phase).toBe('stopped');
      expect(deps.bridge.toolsPaused).toBe(true);
      expect(deps.restoreQueue).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it('reports stop failure without freeing resources, and refuses resume after an unverified restart', async () => {
    const { deps, db } = await fixture();
    deps.runs.stopEmergencyRuns.mockRejectedValue(new Error('fixture execution end not confirmed'));
    try {
      const stop = new EmergencyStop(deps);
      stop.stop();
      await stop.whenIdle();
      expect(stop.status().phase).toBe('stop_failed');
      expect(deps.runs.releaseEmergencyRuns).not.toHaveBeenCalled();
      const restarted = new EmergencyStop(deps);
      expect(() => restarted.resumeFromDesktop()).toThrow('未完成核验');
      expect(deps.restoreQueue).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it.skipIf(process.platform === 'win32').each(['late Worker identity', 'unknown Worker identity', 'unknown tool identity'])(
    'only recovers a started Worker after restart with complete process proof (%s)', async scenario => {
      const { deps, db, a, b } = await fixture();
      const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      const exited = once(worker, 'exit');
      const stopResult = Promise.withResolvers<void>();
      const runId = a.activeRunId!;
      deps.runs.stopEmergencyRuns.mockReturnValue(stopResult.promise);
      if (scenario === 'unknown tool identity') vi.spyOn(deps.bridge, 'emergencyProcessGroups').mockReturnValue([undefined]);
      try {
        await once(worker, 'spawn');
        const stop = new EmergencyStop(deps);
        expect(stop.stop().phase).toBe('stopping');
        expect(readEmergencyStop(deps.ops)?.groupProof?.complete).toBe(false);
        if (scenario !== 'unknown Worker identity') {
          deps.tasks.insertRun({ ...deps.tasks.getRun(runId)!, pgid: worker.pid! });
        }
        stopResult.reject(new Error('Worker exit acknowledgement unavailable'));
        await stop.whenIdle();
        const restart = new TransactionManager(deps.config.dbPath);
        try {
          const reopened = { ...deps, ops: new OpsRepository(restart), tasks: new TaskRepository(restart, new PrivacyMasker()) };
          const restarted = new EmergencyStop(reopened);
          expect(restarted.status().phase).toBe('stop_failed');
          await expect(restarted.recheckFromDesktop()).rejects.toThrow('未完成核验');
          expect(reopened.restoreQueue).not.toHaveBeenCalled();
          expect(reopened.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
          worker.kill('SIGTERM');
          await exited;
          if (scenario !== 'late Worker identity') {
            await expect(restarted.recheckFromDesktop()).rejects.toThrow('未完成核验');
            expect(reopened.restoreQueue).not.toHaveBeenCalled();
            return;
          }
          await restarted.recheckFromDesktop();
          expect(reopened.tasks.getRun(runId)?.status).toBe('failed');
          expect(reopened.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
          expect(readEmergencyStop(reopened.ops)?.groupProof).toMatchObject({ complete: true, groups: [worker.pid] });
          expect(reopened.restoreQueue).not.toHaveBeenCalled();
          expect(restarted.resumeFromDesktop().phase).toBe('running');
          expect(reopened.restoreQueue).toHaveBeenCalledOnce();
        } finally { restart.close(); }
      } finally {
        worker.kill('SIGTERM');
        await exited;
        db.close();
      }
    },
  );

  it.skipIf(process.platform === 'win32')('rechecks a process-free project continuation only after its check lease is reconciled', async () => {
    const { deps, db, a, b } = await fixture();
    const runId = a.activeRunId!;
    try {
      deps.ops.setKv(projectCommandTicketKey(runId), { approvalId: 'project-command:fixture', taskId: a.id, state: 'claimed' });
      deps.ops.setKv('project-check.leases', [{ name: 'outstanding-check' }]);
      const first = new EmergencyStop(deps);
      expect(first.stop().phase).toBe('stopping');
      await first.whenIdle();
      expect(readEmergencyStop(deps.ops)?.groupProof).toMatchObject({ complete: true, groups: [] });
      expect(first.status().phase).toBe('stop_failed');
      const restarted = new EmergencyStop(deps);
      await expect(restarted.recheckFromDesktop()).rejects.toThrow('Could not confirm that every project check stopped');
      expect(deps.restoreQueue).not.toHaveBeenCalled();
      deps.ops.deleteKv('project-check.leases');
      await restarted.recheckFromDesktop();
      expect(deps.tasks.getRun(runId)?.status).toBe('failed');
      expect(deps.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
      expect(restarted.resumeFromDesktop().phase).toBe('running');
    } finally {
      db.close();
    }
  });

  it('records a user review only for the stopped matching CUA Run and never starts a retry', async () => {
    const { deps, db, a, b } = await fixture();
    const stop = new EmergencyStop(deps);
    const { server } = createApiServer({ ...deps, tx: db, projects: new ProjectRepository(db), executors: new ExecutorRegistry(), emergencyStop: stop });
    const runId = a.activeRunId!;
    deps.ops.setKv(cuaActionKey(a.id), { runId, pid: 42, windowId: 7 });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Test API did not bind.');
      const taskUrl = `http://127.0.0.1:${address.port}/v1/tasks/${a.id}`;
      const headers = { authorization: `Bearer ${deps.config.apiToken}`, 'content-type': 'application/json' };
      const confirm = (target: string, auth = headers) => fetch(taskUrl + '/cua-reviewed', {
        method: 'POST', headers: auth, body: JSON.stringify({ runId: target }),
      });
      expect((await confirm(runId, { ...headers, authorization: '' })).status).toBe(401);
      expect((await confirm(runId)).status).toBe(409);
      stop.stop();
      await stop.whenIdle();
      expect(await (await fetch(taskUrl, { headers })).json()).toMatchObject({ cuaReview: { runId, reviewed: false } });
      expect((await confirm(b.activeRunId!)).status).toBe(404);
      deps.ops.setKv(cuaLeaseKey, { token: 'held', runId, serverPid: process.pid, proxy: 'starting' });
      expect((await confirm(runId)).status).toBe(409);
      expect(deps.ops.getKv(cuaActionKey(a.id))).toBeTruthy();
      deps.ops.deleteKv(cuaLeaseKey);
      expect((await confirm(runId)).status).toBe(200);
      expect((await confirm(runId)).status).toBe(200);
      expect(await (await fetch(taskUrl, { headers })).json()).toMatchObject({ cuaReview: { runId, reviewed: true } });
      expect(deps.tasks.listAuditByTask(a.id, 10).filter(entry => entry.entryType === 'cua_review')).toHaveLength(1);
      expect(deps.tasks.getRun(runId)?.status).toBe('failed');
      expect(deps.tasks.getRun(b.activeRunId!)?.status).toBe('queued');
      expect(stop.status().phase).toBe('stopped');
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      db.close();
    }
  });

  it.skipIf(process.platform === 'win32')('can recheck a recorded, vanished process group after an interrupted stop', async () => {
    const { deps, db, a } = await fixture();
    const child = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
    await once(child, 'close');
    deps.runs.pauseForEmergencyStop.mockReturnValue([{ taskId: a.id, runId: a.activeRunId!, pgid: child.pid }]);
    deps.runs.stopEmergencyRuns.mockRejectedValue(new Error('fixture acknowledgement lost'));
    try {
      deps.ops.setKv(cuaActionKey(a.id), { runId: a.activeRunId, pid: 42, windowId: 7 });
      const first = new EmergencyStop(deps);
      first.stop();
      await first.whenIdle();
      const second = new EmergencyStop(deps);
      expect(second.status().phase).toBe('stop_failed');
      await second.recheckFromDesktop();
      expect(second.status().phase).toBe('stopped');
      expect(deps.tasks.getRun(a.activeRunId!)?.errorMessage).toContain('计算器操作结果待核对');
      expect(second.resumeFromDesktop().phase).toBe('running');
      expect(deps.restoreQueue).toHaveBeenCalledOnce();
    } finally { db.close(); }
  });

  it.skipIf(process.platform === 'win32')('routes /stop in chat mode and authorizes resume only with the desktop capability', async () => {
    const { deps, db, home } = await fixture();
    const stop = new EmergencyStop(deps);
    deps.bridge.setEmergencyControl('test-desktop-capability', action => action === 'resume' ? stop.resumeFromDesktop() : stop.status());
    const { server } = createApiServer({ ...deps, tx: db, projects: new ProjectRepository(db), executors: new ExecutorRegistry(), emergencyStop: stop });
    try {
      await deps.bridge.start();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Test API did not bind.');
      const url = `http://127.0.0.1:${address.port}`;
      const headers = { authorization: `Bearer ${deps.config.apiToken}`, 'content-type': 'application/json' };
      expect((await fetch(url + '/v1/ops/emergency-stop', { method: 'POST' })).status).toBe(401);
      const stopStatus = async () => (await fetch(url + '/v1/ops/emergency-stop', { headers })).json();
      expect(await stopStatus()).toMatchObject({ phase: 'running', cuaOccupied: false });
      deps.ops.setKv(cuaLeaseKey, { token: 'local-lease', runId: 'ui-cua-run', serverPid: process.pid, proxy: 'none' });
      expect(await stopStatus()).toEqual({ phase: 'running', message: '队列正在运行。', affectedRuns: 0, cuaOccupied: true });
      deps.ops.deleteKv(cuaLeaseKey);
      expect(await stopStatus()).toMatchObject({ phase: 'running', cuaOccupied: false });
      const response = await fetch(url + '/v1/messages', { headers, method: 'POST', body: JSON.stringify({ text: '/stop', mode: 'chat', clientMessageId: 'stop-request' }) });
      expect(response.status).toBe(200);
      const { originEventId } = await response.json();
      expect(deps.tasks.getTimelineEventById(originEventId)?.metadata.clientMessageId).toBe('stop-request');
      await stop.whenIdle();
      await expect(sendEmergencyControl(deps.config.bridgeSocketPath, deps.config.apiToken, 'resume')).rejects.toThrow('local desktop capability');
      expect(stop.status().phase).toBe('stopped');
      const resumed = await sendEmergencyControl(deps.config.bridgeSocketPath, 'test-desktop-capability', 'resume');
      expect(resumed.phase).toBe('running');
      await fetch(url + '/v1/messages', { headers, method: 'POST', body: JSON.stringify({ text: '/stop', mode: 'chat', clientMessageId: 'stop-request' }) });
      expect(stop.status().phase).toBe('running');
    } finally {
      await deps.bridge.close();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      db.close();
    }
  });

  it('holds the in-memory queue while paused and grants once on resume', () => {
    const slots = new WorkerSlotScheduler(1, 0);
    expect(slots.tryAcquire('a', 'ra', 'background')).toBe('regular');
    const grant = vi.fn();
    slots.enqueue('b', 'rb', 'background', grant);
    slots.pause();
    slots.release('a', 'ra');
    expect(grant).not.toHaveBeenCalled();
    expect(slots.status().queuedBackground).toBe(1);
    slots.resume();
    slots.resume();
    expect(grant).toHaveBeenCalledOnce();
  });

  it.each([false, true])('accepts only the Telegram owner and records one urgent /stop (failed reply: %s)', async missedReply => {
    const { deps, db } = await fixture();
    const stop = new EmergencyStop(deps);
    const sendText = vi.fn().mockResolvedValue(300);
    const telegram = { ...deps, alwaysOn: new AlwaysOnRepository(db), ingressToken: 'fixture', emergencyStop: stop, telegramOwnerId: 99 };
    const update = (id: number) => ({
      update_id: 300, message: { message_id: 10, chat: { id, type: 'private' as const }, from: { id },
        text: '/stop', reply_to_message: { message_id: 9 }, date: 1 },
    });
    try {
      await routeTelegramUpdate(telegram, { sendText }, update(98));
      expect(sendText).not.toHaveBeenCalled();
      if (missedReply) {
        sendText.mockRejectedValueOnce(new Error('fixture send failure'));
        await expect(routeTelegramUpdate(telegram, { sendText }, update(99))).rejects.toThrow('fixture send failure');
        await stop.whenIdle();
        expect(stop.status().phase).toBe('stopped');
        expect(stop.resumeFromDesktop().phase).toBe('running');
      }
      await routeTelegramUpdate(telegram, { sendText }, update(99));
      expect(sendText).toHaveBeenLastCalledWith(expect.stringContaining(missedReply ? '队列正在运行' : '已暂停派发'), { urgent: true });
      await stop.whenIdle();
      expect(stop.status().phase).toBe(missedReply ? 'running' : 'stopped');
      await routeTelegramUpdate(telegram, { sendText }, update(99));
      expect(sendText).toHaveBeenCalledTimes(missedReply ? 2 : 1);
      expect(deps.runs.stopEmergencyRuns).toHaveBeenCalledOnce();
      const ref = deps.tasks.findTimelineEventByExternalMessage('telegram', 'tg:99:10');
      expect(deps.tasks.getTimelineEventById(ref!.id)?.metadata).toMatchObject({ routerTrace: { stage: 0, decision: { command: 'stop_all' } } });
    } finally { db.close(); }
  });
});
