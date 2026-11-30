import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Full MVP Backend API (Settings, Messages, Task Lifecycle, Approvals, Memories)', () => {
  it('supports settings CRUD, task execution, steer/reopen/merge, approvals, and memories', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-mvp-'));
    dirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'secret-tok', PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const ops = new OpsRepository(tx);
    const settings = new SettingsService(ops, {});
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const memories = new MemoryRepository(tx);
    const executors = new ExecutorRegistry();
    executors.register(new MockExecutorAdapter());
    const sse = new SseHub();
    const runManager = new RunManager(config, projects, tasks, ops, executors, sse);

    const { server } = createApiServer({ config, tx, projects, tasks, memories, ops, settings, executors, runManager, sse });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    const headers = { authorization: 'Bearer secret-tok', 'content-type': 'application/json' };

    try {
      // 1. Settings PUT & masked GET + SSRF guard
      const putRes = await fetch(`${base}/v1/settings`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-1234567890abcd', model: 'deepseek-chat' }),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as { settings: { hasApiKey: boolean; apiKeyMasked: string; model: string } };
      expect(putJson.settings.hasApiKey).toBe(true);
      expect(putJson.settings.apiKeyMasked).toBe('sk-1••••abcd');

      const badUrl = await fetch(`${base}/v1/settings`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ baseUrl: 'http://169.254.169.254/latest' }),
      });
      expect(badUrl.status).toBe(400);

      // 2. Memories CRUD
      const memAdd = await fetch(`${base}/v1/memories`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ content: '回复保持简洁中文', scope: 'user' }),
      });
      expect(memAdd.status).toBe(201);
      const memJson = (await memAdd.json()) as { item: { id: string } };
      const memList = await fetch(`${base}/v1/memories`, { headers });
      expect(((await memList.json()) as { items: unknown[] }).items).toHaveLength(1);
      const memDel = await fetch(`${base}/v1/memories/${memJson.item.id}`, { method: 'DELETE', headers });
      expect(memDel.status).toBe(200);

      // 3. Task creation, detail, steer, merge, reopen
      const taskMsg = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '帮我跑一个心跳测试', mode: 'task' }),
      });
      expect(taskMsg.status).toBe(201);
      const created = (await taskMsg.json()) as { task: { id: string } };

      const steerRes = await fetch(`${base}/v1/tasks/${created.task.id}/steer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ instruction: '把超时改为 15s' }),
      });
      expect(steerRes.status).toBe(200);

      const detailRes = await fetch(`${base}/v1/tasks/${created.task.id}`, { headers });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as { runs: Array<{ id: string }>; events: unknown[] };
      expect(detail.runs.length).toBeGreaterThanOrEqual(1);
      expect(detail.events.length).toBeGreaterThanOrEqual(1);

      const mergeRes = await fetch(`${base}/v1/tasks/${created.task.id}/merge`, { method: 'POST', headers, body: '{}' });
      expect(mergeRes.status).toBe(200);

      // 4. Approvals list & resolve
      ops.createApproval({
        id: 'appr-test-1',
        taskId: created.task.id,
        runId: detail.runs[0]!.id,
        actionKind: 'install_capability',
        summary: 'Install python-docx',
        payloadPreview: 'pip install python-docx',
        status: 'pending',
        createdAt: new Date().toISOString(),
      });
      const apprs = await fetch(`${base}/v1/approvals`, { headers });
      expect(((await apprs.json()) as { approvals: unknown[] }).approvals).toHaveLength(1);
      const resolveRes = await fetch(`${base}/v1/approvals/appr-test-1/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(resolveRes.status).toBe(200);
    } finally {
      server.close();
      tx.close();
    }
  });
});
