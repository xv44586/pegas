import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project, Task } from '@pegas/contracts';
import { assertTaskTransitionAllowed, handleExtendedRoutes } from '../server/src/api/routes-tasks.js';
import { createApiServer, type ServerDeps } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { ContextAssembler } from '../server/src/domain/context-assembler.js';
import type { HttpError } from '../server/src/domain/errors.js';
import { MemoryService } from '../server/src/domain/memory-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { executeBuiltinTool } from '../server/src/executor/builtin-tools.js';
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

function createRouteEnv(options?: { omitMemoryService?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-p0-guards-'));
  dirs.push(dir);
  const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: 'p0-test-token', PEGAS_PORT: '0' });
  const tx = new TransactionManager(config.dbPath);
  const masker = new PrivacyMasker();
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, masker);
  const memories = new MemoryRepository(tx);
  const ops = new OpsRepository(tx);
  const memoryService = new MemoryService(memories, masker, config.memoryDir, config.projectsDir);
  const executors = new ExecutorRegistry();
  executors.register(new MockExecutorAdapter());
  const deps: ServerDeps = {
    config,
    tx,
    projects,
    tasks,
    memories,
    ...(options?.omitMemoryService ? {} : { memoryService }),
    ops,
    executors,
    sse: new SseHub(),
  };

  const invoke = async (method: string, pathWithQuery: string, body: unknown = {}) => {
    let statusCode = 0;
    let rawBody = '';
    const req = { method, url: pathWithQuery } as IncomingMessage;
    const res = {
      writeHead(code: number) {
        statusCode = code;
        return res;
      },
      end(chunk?: string) {
        rawBody = chunk ?? '';
        return res;
      },
    } as unknown as ServerResponse;
    const handled = await handleExtendedRoutes(
      req,
      res,
      new URL(pathWithQuery, 'http://localhost'),
      deps,
      async () => body,
    );
    return { handled, statusCode, json: rawBody ? JSON.parse(rawBody) : null };
  };

  return { dir, tx, tasks, memories, memoryService, deps, invoke };
}

function insertTaskWithStatus(tasks: TaskRepository, id: string, status: Task['status']): void {
  const now = new Date().toISOString();
  tasks.insertTask({
    id,
    projectId: null,
    title: `Task ${id}`,
    intent: 'Test state transition guard',
    clarifiedGoal: 'Test state transition guard',
    workspaceMode: { kind: 'none' },
    workerProfile: 'general',
    executionMode: 'standard',
    executorId: 'mock',
    status,
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: 'run-1',
    createdAt: now,
    updatedAt: now,
  });
}

describe('P0 Task state transition guards & safe route parameter decoding', () => {
  it('returns 400 on malformed percent-encoded route parameters including /v1/messages/:id/edit', async () => {
    const { tx, deps, invoke } = createRouteEnv();
    const { server } = createApiServer(deps);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await expect(
        invoke('POST', '/v1/tasks/%E0%A4%A/reopen', {}),
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_route_param' } satisfies Partial<HttpError>);

      await expect(
        invoke('POST', '/v1/tasks/task-1/followups/%E0%A4%A', { action: 'cancel' }),
      ).rejects.toMatchObject({ statusCode: 400, code: 'invalid_route_param' } satisfies Partial<HttpError>);

      const editRes = await fetch(`${base}/v1/messages/%E0%A4%A/edit`, {
        method: 'POST',
        headers: { authorization: 'Bearer p0-test-token', 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'edited' }),
      });
      expect(editRes.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
    }
  });
});
