import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { recordApprovalLock } from '../server/src/domain/approval-lock.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService, type PublicRuntimeSettings } from '../server/src/domain/settings-service.js';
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
  it('rejects invalid permission presets and treats stored invalid values as read-only', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-settings-policy-'));
    dirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'fixture', PEGAS_V3_PI_RPC: '1' });
    const tx = new TransactionManager(config.dbPath);
    const ops = new OpsRepository(tx);
    const settings = new SettingsService(ops, {});
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const { server } = createApiServer({ config, tx, ops, settings, projects, tasks, executors: new ExecutorRegistry(), sse: new SseHub() });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/settings`;
      const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
      const read = async () => (await (await fetch(url, { headers })).json()).settings.approvalPolicy;
      const write = (approvalPolicy: unknown) => fetch(url, { method: 'PUT', headers, body: JSON.stringify({ approvalPolicy }) });
      expect(await read()).toBe('ask');
      for (const preset of ['read_only', 'ask', 'workspace_auto', 'read_only']) {
        const response = await write(preset);
        expect(response.status).toBe(200);
        expect((await response.json()).settings.approvalPolicy).toBe(preset);
      }
      for (const invalid of ['readonly', '', 1, { mode: 'ask' }, null]) {
        const response = await write(invalid);
        expect(response.status).toBe(400);
        await response.json();
        expect(await read()).toBe('read_only');
      }
      const persisted = tx.db.prepare("SELECT key FROM kv_state WHERE key LIKE 'settings.runtime%'").get() as { key: string };
      const current = settings.getStored();
      ops.setKv(persisted.key, { ...current, approvalPolicy: null });
      expect(await read()).toBe('read_only');
      expect(settings.getStored().approvalPolicy).toBe('read_only');
      ops.setKv(persisted.key, { ...current, approvalPolicy: 'unrecognized' });
      expect(await read()).toBe('read_only');
      ops.setKv(persisted.key, { ...current, approvalPolicy: undefined });
      expect(await read()).toBe('ask');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      tx.close();
    }
  });

  it('uses the selected provider default in Stage 1 after saving the provider pool', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-router-binding-'));
    dirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'router-test-token', PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const ops = new OpsRepository(tx);
    const settings = new SettingsService(ops, {});
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const { server } = createApiServer({ config, tx, ops, settings, projects, tasks, executors: new ExecutorRegistry(), sse: new SseHub() });
    const routedModels: string[] = [];
    const gateway = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as { model: string; response_format?: unknown };
      if (payload.response_format) routedModels.push(payload.model);
      if (payload.model === 'gpt-4o-mini') {
        res.writeHead(404).end();
        return;
      }
      const content = payload.response_format ? '{"action":"route_to_chat","confidence":0.95}' : '你好';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });

    try {
      await Promise.all([server, gateway].map((s) => new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`;
      const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
      const providers = [
        { id: 'default', name: 'Local gateway', baseUrl: gatewayUrl, defaultModel: 'gateway/chat' },
        { id: 'alternate', name: 'Alternate', baseUrl: gatewayUrl, defaultModel: 'gateway/alternate' },
      ];
      const save = async (patch: Parameters<SettingsService['update']>[0]) => {
        const response = await fetch(`${base}/v1/settings`, { method: 'PUT', headers, body: JSON.stringify(patch) });
        expect(response.status).toBe(200);
        return ((await response.json()) as { settings: PublicRuntimeSettings }).settings;
      };
      const route = async (text: string) => {
        const response = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ text, mode: 'auto' }) });
        expect(response.status).toBe(200);
        return (await response.json()).routerTrace;
      };

      await save({ providers, model: 'gateway/chat', routerModel: 'gpt-4o-mini' });
      const saved = await save({ providers, activeChatProviderId: 'default', activeRouterProviderId: 'default', model: 'gateway/chat' });
      const firstTrace = await route('你好，今天星期几？');
      expect(routedModels).toEqual(['gateway/chat']);
      expect(firstTrace).toMatchObject({ stage: 1, model: 'Local gateway/gateway/chat' });
      expect(saved.routerModel).toBe('gateway/chat');

      const switched = await save({ activeRouterProviderId: 'alternate' });
      expect(switched.routerModel).toBe('gateway/alternate');
      expect(switched.model).toBe('gateway/chat');
      expect(await route('你好，你叫什么名字？')).toMatchObject({ stage: 1, model: 'Alternate/gateway/alternate' });
      expect(routedModels).toEqual(['gateway/chat', 'gateway/alternate']);

      providers[1]!.defaultModel = 'gateway/alternate-v2';
      expect((await save({ providers })).routerModel).toBe('gateway/alternate-v2');
      expect((await save({ activeRouterProviderId: 'alternate', routerModel: 'gateway/router' })).routerModel).toBe('gateway/router');
      expect((await save({ approvalPolicy: 'read_only' })).routerModel).toBe('gateway/router');
      const readback = await fetch(`${base}/v1/settings`, { headers });
      expect(readback.status).toBe(200);
      expect((await readback.json()).settings).toMatchObject({ activeRouterProviderId: 'alternate', routerModel: 'gateway/router' });
    } finally {
      server.close();
      gateway.close();
      tx.close();
    }
  });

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
    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });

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

      tasks.updateTaskStatus(created.task.id, 'running');
      const steerRes = await fetch(`${base}/v1/tasks/${created.task.id}/steer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ instruction: '把超时改为 15s' }),
      });
      expect(steerRes.status).toBe(200);

      tasks.updateTaskStatus(created.task.id, 'waiting_approval');
      const blockedSteer = await fetch(`${base}/v1/tasks/${created.task.id}/steer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ instruction: '绕过审批重跑', mode: 'supersede' }),
      });
      expect(blockedSteer.status).toBe(409);

      const archiveRes = await fetch(`${base}/v1/tasks/${created.task.id}/archive`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ archived: true }),
      });
      expect(archiveRes.status).toBe(200);
      const archivedTask = { status: 'waiting_approval', uiArchivedAt: expect.any(String) };
      expect(await archiveRes.json()).toMatchObject({ task: archivedTask });

      const detailRes = await fetch(`${base}/v1/tasks/${created.task.id}`, { headers });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as { runs: Array<{ id: string }>; events: unknown[] };
      expect(detail).toMatchObject({ task: archivedTask });
      expect(detail.runs.length).toBeGreaterThanOrEqual(1);
      expect(detail.events.length).toBeGreaterThanOrEqual(1);

      const blockedMerge = await fetch(`${base}/v1/tasks/${created.task.id}/merge`, { method: 'POST', headers, body: '{}' });
      expect(blockedMerge.status).toBe(409);
      tasks.updateTaskStatus(created.task.id, 'completed');
      const mergeRes = await fetch(`${base}/v1/tasks/${created.task.id}/merge`, { method: 'POST', headers, body: '{}' });
      expect(mergeRes.status).toBe(200);

      // 4. Approvals list & resolve
      const parkedRunId = 'run-test-parked';
      tasks.insertRun({ ...tasks.getRun(detail.runs[0]!.id)!, id: parkedRunId, status: 'waiting_approval', finishedAt: null });
      tasks.updateTaskStatus(created.task.id, 'waiting_approval', parkedRunId);
      ops.createApproval({
        id: 'appr-test-1',
        taskId: created.task.id,
        runId: parkedRunId,
        actionKind: 'install_capability',
        summary: 'Install python-docx',
        payloadPreview: 'pip install python-docx',
        status: 'pending',
        createdAt: new Date().toISOString(),
      });
      recordApprovalLock(ops, 'appr-test-1', { actionKind: 'install_capability', summary: 'Install python-docx', payloadPreview: 'pip install python-docx' });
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

  it('reports llmConfigured accurately for fresh install, API key, local gateway, authMode none, and custom headers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-llm-cfg-'));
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
    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });

    const { server } = createApiServer({ config, tx, projects, tasks, memories, ops, settings, executors, runManager, sse });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    const headers = { authorization: 'Bearer secret-tok', 'content-type': 'application/json' };

    const getSettings = async (): Promise<PublicRuntimeSettings> => {
      const res = await fetch(`${base}/v1/settings`, { headers });
      expect(res.status).toBe(200);
      return ((await res.json()) as { settings: PublicRuntimeSettings }).settings;
    };
    const putSettings = async (body: Record<string, unknown>): Promise<PublicRuntimeSettings> => {
      const res = await fetch(`${base}/v1/settings`, { method: 'PUT', headers, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
      return ((await res.json()) as { settings: PublicRuntimeSettings }).settings;
    };

    try {
      // 1. Fresh install: public default OpenAI URL with empty key -> not configured
      const initial = await getSettings();
      expect(initial.hasApiKey).toBe(false);
      expect(initial.llmConfigured).toBe(false);

      // 2. Magpie local gateway preset (127.0.0.1, bearer, empty key) -> configured without key
      const magpie = await putSettings({
        providers: [{
          id: 'magpie',
          name: 'Magpie 本地网关',
          protocol: 'openai-chat',
          authMode: 'bearer',
          baseUrl: 'http://127.0.0.1:3425/v1',
          defaultModel: 'deepseek/deepseek-chat',
          models: [],
          enabled: true,
        }],
        activeChatProviderId: 'magpie',
        activeRouterProviderId: 'magpie',
      });
      expect(magpie.hasApiKey).toBe(false);
      expect(magpie.llmConfigured).toBe(true);

      // 3. authMode 'none' on any endpoint -> configured without key
      const keyless = await putSettings({
        providers: [{
          id: 'ollama',
          name: 'Ollama',
          protocol: 'openai-chat',
          authMode: 'none',
          baseUrl: 'https://llm.example.com/v1',
          defaultModel: 'qwen2.5:14b',
          models: [],
          enabled: true,
        }],
        activeChatProviderId: 'ollama',
        activeRouterProviderId: 'ollama',
      });
      expect(keyless.hasApiKey).toBe(false);
      expect(keyless.llmConfigured).toBe(true);

      // 4. Custom headers auth without apiKey -> configured
      const customHeader = await putSettings({
        providers: [{
          id: 'custom-hdr',
          name: 'Custom Header Gateway',
          protocol: 'openai-chat',
          authMode: 'bearer',
          baseUrl: 'https://gateway.example.com/v1',
          customHeaders: { 'X-Gateway-Token': 'gw-token-1' },
          defaultModel: 'gpt-4o-mini',
          models: [],
          enabled: true,
        }],
        activeChatProviderId: 'custom-hdr',
        activeRouterProviderId: 'custom-hdr',
      });
      expect(customHeader.hasApiKey).toBe(false);
      expect(customHeader.llmConfigured).toBe(true);

      // 5. Public cloud endpoint with bearer auth and empty key -> not configured
      const unconfiguredCloud = await putSettings({
        providers: [{
          id: 'cloud-no-key',
          name: 'DeepSeek',
          protocol: 'openai-chat',
          authMode: 'bearer',
          baseUrl: 'https://api.deepseek.com/v1',
          defaultModel: 'deepseek-chat',
          models: [],
          enabled: true,
        }],
        activeChatProviderId: 'cloud-no-key',
        activeRouterProviderId: 'cloud-no-key',
      });
      expect(unconfiguredCloud.hasApiKey).toBe(false);
      expect(unconfiguredCloud.llmConfigured).toBe(false);

      // 6. Public cloud endpoint with API key -> configured
      const configuredCloud = await putSettings({ apiKey: 'sk-deepseek-123456' });
      expect(configuredCloud.hasApiKey).toBe(true);
      expect(configuredCloud.llmConfigured).toBe(true);
    } finally {
      server.close();
      tx.close();
    }
  });
});
