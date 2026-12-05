import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { BriefingService } from '../server/src/domain/briefing-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Control Plane API, Fail-Closed Auth & SSE', () => {
  it('keeps the daily briefing available without the retired Run feedback table and routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p-briefing-'));
    dirs.push(dir);
    const token = 'briefing-retirement';
    const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: token });
    const tx = new TransactionManager(':memory:');
    tx.db.exec('DROP TABLE IF EXISTS run_feedback');
    const masker = new PrivacyMasker();
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, masker);
    const ops = new OpsRepository(tx);
    const briefing = new BriefingService(projects, tasks, new MemoryRepository(tx, masker), ops);
    const { server } = createApiServer({ config, tx, projects, tasks, executors: new ExecutorRegistry(), sse: new SseHub(), briefing });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    try {
      const response = await fetch(base + '/v1/briefing', { headers });
      expect(response.status).toBe(200);
      const { briefing: daily } = await response.json();
      expect(daily).toMatchObject({ runningCount: 0, waitingCount: 0, yesterdaySpendUsd: 0, byProject: [] });
      expect(daily).not.toHaveProperty('harnessFeedback');
      const retired = await Promise.all([
        fetch(base + '/v1/ops/feedback', { headers }),
        fetch(base + '/v1/tasks/task-fixture/feedback', { headers }),
        fetch(base + '/v1/runs/run-fixture/feedback', { method: 'POST', headers, body: '{"rating":"down"}' }),
      ]);
      expect(retired.map((result) => result.status)).toEqual([404, 404, 404]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
    }
  });

  it('enforces Fail-Closed Bearer auth, Zod validation, /healthz, and /internal/drain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-v2-api-'));
    dirs.push(dir);
    const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: 'secret-token-123' });
    const tx = new TransactionManager(config.dbPath);
    const executors = new ExecutorRegistry();
    executors.register(new MockExecutorAdapter());
    const sse = new SseHub();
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

    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, schemaVersion: 12, executorHealthy: true });

    // Missing or malformed auth -> 401
    expect((await fetch(`${base}/v1/projects`)).status).toBe(401);
    expect((await fetch(`${base}/v1/projects`, { headers: { authorization: 'secret-token-123' } })).status).toBe(401);

    const authHeaders = { authorization: 'Bearer secret-token-123', 'content-type': 'application/json' };
    // Invalid Zod payload -> 400
    expect((await fetch(`${base}/v1/projects`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ id: '' }) })).status).toBe(400);

    // Valid project creation -> 201
    const now = new Date().toISOString();
    const created = await fetch(`${base}/v1/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'proj-toy', name: '智能玩具服务端', defaultExecutor: 'mock', createdAt: now, updatedAt: now }),
    });
    expect(created.status).toBe(201);

    const list = await (await fetch(`${base}/v1/projects`, { headers: authHeaders })).json();
    expect(list.projects).toHaveLength(1);

    const drain = await (await fetch(`${base}/internal/drain`, { method: 'POST', headers: authHeaders })).json();
    expect(drain).toMatchObject({ draining: true, activeRuns: 0 });

    server.close();
    tx.close();
  });
});
