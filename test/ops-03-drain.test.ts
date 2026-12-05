import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { MAX_TAINT_SCAN_CHARS, RunTaintTracker } from '../server/src/domain/taint-tracker.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class MockSseResponse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  throwOnWrite = false;
  backpressure = false;

  writeHead(status: number, headers: Record<string, string> = {}) {
    this.statusCode = status;
    this.headers = headers;
    return this;
  }

  write(chunk: string): boolean {
    if (this.throwOnWrite) {
      throw new Error('EPIPE: broken pipe');
    }
    this.chunks.push(chunk);
    return !this.backpressure;
  }

  end(chunk?: string) {
    if (chunk) this.chunks.push(chunk);
    this.writableEnded = true;
    this.emit('close');
    return this;
  }

  destroy() {
    this.destroyed = true;
    this.emit('close');
    return this;
  }
}

function makeTask(id: string, status: Task['status'] = 'running', title = `Task ${id}`): Task {
  const now = new Date().toISOString();
  return {
    id,
    projectId: null,
    title,
    intent: title,
    clarifiedGoal: title,
    workspaceMode: { kind: 'none' },
    workerProfile: 'general',
    executionMode: 'standard',
    executorId: 'mock',
    status,
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe('Upgrade drain and activation', () => {
  it('closes SSE on drain and rejects writes with 503 while draining', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-p1-cors-drain-'));
    tempDirs.push(dir);
    const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: 'p1-secret', PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const executors = new ExecutorRegistry();
    executors.register(new MockExecutorAdapter());
    const sse = new SseHub({ keepaliveIntervalMs: 0 });
    const { server } = createApiServer({
      config,
      tx,
      projects: new ProjectRepository(tx),
      tasks: new TaskRepository(tx, new PrivacyMasker()),
      executors,
      sse,
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { authorization: 'Bearer p1-secret', 'content-type': 'application/json' };

    try {
      // Attach a mock SSE client to confirm /internal/drain triggers sse.closeAll()
      const sseClient = new MockSseResponse();
      sse.add(sseClient as unknown as ServerResponse);
      expect(sse.clientCount).toBe(1);

      // Trigger drain
      const drainRes = await fetch(`${base}/internal/drain`, { method: 'POST', headers: authHeaders });
      expect(drainRes.status).toBe(200);
      expect(await drainRes.json()).toMatchObject({ draining: true });
      expect(sse.clientCount).toBe(0);
      expect(sseClient.writableEnded).toBe(true);

      // Write requests after drain -> 503 Service Unavailable
      const now = new Date().toISOString();
      const postProject = await fetch(`${base}/v1/projects`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: 'p-1', name: 'Blocked', defaultExecutor: 'mock', createdAt: now, updatedAt: now }),
      });
      expect(postProject.status).toBe(503);

      const postMessage = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'hello while draining' }),
      });
      expect(postMessage.status).toBe(503);

      // GET /healthz and GET /v1/projects remain available while draining
      const healthAfterDrain = await fetch(`${base}/healthz`);
      expect(healthAfterDrain.status).toBe(200);
      expect(await healthAfterDrain.json()).toMatchObject({ draining: true });
      const state = await fetch(`${base}/internal/upgrade-status`, { headers: authHeaders });
      const instance = await state.json() as { instanceId: string; draining: boolean };
      expect(instance).toMatchObject({ instanceId: expect.any(String), draining: true });
      const resumed = await fetch(`${base}/internal/resume`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ instanceId: instance.instanceId }),
      });
      expect(resumed.status).toBe(200);
      expect(await resumed.json()).toMatchObject({ draining: false });
      const getProjects = await fetch(`${base}/v1/projects`, { headers: authHeaders });
      expect(getProjects.status).toBe(200);
    } finally {
      server.close();
      tx.close();
    }
  });
  it('authorizes upgrade control only on a loopback socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-loopback-drain-'));
    tempDirs.push(dir);
    const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: randomUUID() });
    const tx = new TransactionManager(config.dbPath);
    const executors = new ExecutorRegistry();
    executors.register(new MockExecutorAdapter());
    const onDrainChange = vi.fn();
    const { server } = createApiServer({ config, tx, executors, onDrainChange, sse: new SseHub(),
      tasks: new TaskRepository(tx, new PrivacyMasker()), projects: new ProjectRepository(tx) });
    // Inject the peer address while keeping the fixture listener local to this machine.
    server.prependListener('request', (req) => {
      if (req.headers['x-fixture-peer'] === 'remote') {
        Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.10', configurable: true });
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json', connection: 'close' };
    try {
      const self = await fetch(base + '/internal/upgrade-status', { headers: auth });
      const { instanceId } = await self.json();
      expect(self.status).toBe(200);
      const remoteHeaders = { ...auth, 'x-fixture-peer': 'remote' };
      expect((await fetch(base + '/v1/projects', { headers: remoteHeaders })).status).toBe(200);
      expect((await fetch(base + '/internal/upgrade-status', { headers: remoteHeaders })).status).toBe(403);
      expect((await fetch(base + '/internal/drain', { method: 'POST', headers: remoteHeaders })).status).toBe(403);
      expect((await fetch(base + '/internal/resume', { method: 'POST', headers: remoteHeaders,
        body: JSON.stringify({ instanceId }) })).status).toBe(403);
      expect(onDrainChange).not.toHaveBeenCalled();
    } finally {
      server.close();
      tx.close();
    }
  });

  it('counts a starting worker and an already admitted write during drain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-drain-start-'));
    tempDirs.push(dir);
    const fixtureToken = 'drain-fixture';
    const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: fixtureToken });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const projects = new ProjectRepository(tx);
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    executors.register({
      id: 'mock',
      async healthCheck() {
        entered.resolve();
        await release.promise;
        return { ok: true };
      },
      async startRun() { throw new Error('fixture stopped before executor start'); },
    });
    const runManager = new RunManager(config, projects, tasks, ops, executors, sse);
    const stopBackground = vi.fn();
    const { server } = createApiServer({ config, tx, tasks, projects, executors, sse, runManager, onDrainChange: stopBackground });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: `Bearer ${fixtureToken}`, 'content-type': 'application/json' };
    const readStatus = async () => (await fetch(`${base}/internal/upgrade-status`, { headers })).json();

    const task = makeTask('task-starting');
    task.activeRunId = 'run-starting';
    tasks.insertTask(task);
    const starting = runManager.startRun(task, 'run-starting');
    const pending = httpRequest(`${base}/v1/projects`, {
      method: 'POST', headers: { ...headers, 'content-length': 2 },
    });
    const response = new Promise<number>((resolve, reject) => {
      pending.on('error', reject);
      pending.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    });
    pending.write('{');
    try {
      await entered.promise;
      await vi.waitFor(async () => expect(await readStatus()).toMatchObject({ activeRuns: 1, activeWrites: 1 }));
      expect(runManager.activeCount()).toBe(0);
      const drain = await fetch(`${base}/internal/drain`, { method: 'POST', headers });
      expect(await drain.json()).toMatchObject({ draining: true, activeRuns: 1, activeWrites: 1 });
      expect(stopBackground).toHaveBeenCalledWith(true);
      pending.end('}');
      expect(await response).toBe(400);
      await runManager.cancel(task.id);
      release.resolve();
      await starting;
      expect(await readStatus()).toMatchObject({ draining: true, activeRuns: 0, activeWrites: 0 });
    } finally {
      pending.destroy();
      release.resolve();
      await starting;
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      tx.close();
    }
  });

});
