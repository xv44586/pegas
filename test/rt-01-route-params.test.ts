import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';
import { pegasApi } from '../web/src/api/client.js';

async function withApi<T>(test: (fixture: {
  base: string;
  auth: HeadersInit;
  tasks: TaskRepository;
}) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-route-params-'));
  const token = 'route-params-fixture';
  const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: token, PEGAS_PORT: '0' });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const executors = new ExecutorRegistry();
  executors.register(new MockExecutorAdapter());
  const { server } = createApiServer({ config, tx, projects: new ProjectRepository(tx), tasks, executors, sse: new SseHub() });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    vi.stubGlobal('window', { pegasDesktop: { apiBaseUrl: base, apiToken: token } });
    return await test({ base, auth, tasks });
  } finally {
    vi.unstubAllGlobals();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('encoded control-plane route parameters', () => {
  it('returns 400 for malformed encoding on all affected HTTP routes', () =>
    withApi(async ({ base, auth }) => {
      const paths = [
        ['POST', '/v1/messages/clarifications/%E0%A4%A/resolve'],
        ['POST', '/v1/tasks/%E0%A4%A/reopen'],
        ['POST', '/v1/tasks/task-1/followups/%E0%A4%A'],
        ['DELETE', '/v1/projects/%E0%A4%A'],
      ];
      for (const [method, path] of paths) {
        const response = await fetch(base + path, { method, headers: auth, body: '{}' });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: 'invalid_route_param' });
      }
    }));

  it('archives the exact project through the browser client without changing similarly named records', () =>
    withApi(async () => {
      const percentId = 'report%20draft';
      const spaceId = 'report draft';
      const separatorsId = '工作 / 计划?#';
      const now = new Date().toISOString();
      for (const id of [percentId, spaceId, separatorsId]) {
        await pegasApi.upsertProject({
          id, name: id, description: '', workspacePaths: [], worktreeBootstrapCmd: null,
          defaultExecutor: 'mock', mergePolicy: 'manual', allowedConnectionIds: [],
          archivedAt: null, createdAt: now, updatedAt: now,
        });
      }

      expect(await pegasApi.archiveProject(percentId)).toMatchObject({ ok: true, archivedId: percentId });
      expect(await pegasApi.archiveProject(separatorsId)).toMatchObject({ ok: true, archivedId: separatorsId });
      expect((await pegasApi.listProjects()).projects.map((project) => project.id)).toEqual([spaceId]);
    }));

  it('opens an existing task with reserved characters through the browser client', () =>
    withApi(async ({ tasks }) => {
      const id = '事项 / 计划%20a?#';
      const now = new Date().toISOString();
      tasks.insertTask({
        id, title: '原有事项', intent: '继续查看原有事项', clarifiedGoal: '',
        projectId: null, workspaceMode: { kind: 'none' }, executorId: 'mock',
        workerProfile: 'general', executionMode: 'standard', status: 'completed',
        createdAt: now, updatedAt: now, mergedAt: null, reopenedCount: 0,
        upstreamTaskIds: [], activeRunId: null,
      });

      expect(await pegasApi.getTaskDetail(id)).toMatchObject({ task: { id, title: '原有事项' } });
    }));
});
