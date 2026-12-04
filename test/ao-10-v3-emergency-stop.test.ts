import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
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
import { EmergencyStop, readEmergencyStop } from '../server/src/domain/emergency-stop.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { WorkerSlotScheduler } from '../server/src/executor/slot-scheduler.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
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

  it.skipIf(process.platform === 'win32')('can recheck a recorded, vanished process group after an interrupted stop', async () => {
    const { deps, db, a } = await fixture();
    const child = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
    await once(child, 'close');
    deps.runs.pauseForEmergencyStop.mockReturnValue([{ taskId: a.id, runId: a.activeRunId!, pgid: child.pid }]);
    deps.runs.stopEmergencyRuns.mockRejectedValue(new Error('fixture acknowledgement lost'));
    try {
      const first = new EmergencyStop(deps);
      first.stop();
      await first.whenIdle();
      const second = new EmergencyStop(deps);
      expect(second.status().phase).toBe('stop_failed');
      await second.recheckFromDesktop();
      expect(second.status().phase).toBe('stopped');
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
      const response = await fetch(url + '/v1/messages', { headers, method: 'POST', body: JSON.stringify({ text: '/stop', mode: 'chat', clientMessageId: 'stop-request' }) });
      expect(response.status).toBe(200);
      await stop.whenIdle();
      await expect(sendEmergencyControl(home, deps.config.apiToken, 'resume')).rejects.toThrow('local desktop capability');
      expect(stop.status().phase).toBe('stopped');
      const resumed = await sendEmergencyControl(home, 'test-desktop-capability', 'resume');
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

  it('accepts only the Telegram owner and intercepts /stop before interpreting a reply', async () => {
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
      await routeTelegramUpdate(telegram, { sendText }, update(99));
      expect(sendText).toHaveBeenCalledWith(expect.stringContaining('已暂停派发'), { urgent: true });
      await stop.whenIdle();
      expect(stop.status().phase).toBe('stopped');
    } finally { db.close(); }
  });
});
