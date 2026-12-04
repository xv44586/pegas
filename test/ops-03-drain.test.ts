import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalRequestSchema,
  PermissionPolicyConfigSchema,
  SseMessageSchema,
  TimelineEventMetadataSchema,
  type Task,
} from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { AutoGuardPipeline } from '../server/src/domain/auto-guard.js';
import type { LlmClient } from '../server/src/domain/llm-client.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { PureRouterService } from '../server/src/domain/router-service.js';
import { MAX_TAINT_SCAN_CHARS, RunTaintTracker } from '../server/src/domain/taint-tracker.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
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

describe('Wave 2 Batch 2C — Routing Snapshot, SSE Hardening, Strict CORS & Taint Security', () => {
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
      const getProjects = await fetch(`${base}/v1/projects`, { headers: authHeaders });
      expect(getProjects.status).toBe(200);
    } finally {
      server.close();
      tx.close();
    }
  });
});
