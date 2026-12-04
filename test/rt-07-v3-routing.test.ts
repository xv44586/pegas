import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import type { PegasConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { resolveContinueTransition } from '../server/src/domain/task-transition.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { recoverRoutedRun } from '../server/src/scheduler/routed-message-runs.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function withRouterFixture(run: (fixture: {
  send: (body: Record<string, unknown>, path?: string) => Promise<Response>;
  model: (response: object) => void;
  prompts: string[];
  tasks: TaskRepository;
  config: PegasConfig;
}) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-v3-router-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(config.dbPath);
  const prompts: string[] = [];
  const results: object[] = [];
  const gateway = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk.toString();
    const json = JSON.parse(body) as { messages: Array<{ content: string }> };
    prompts.push(json.messages.map((message) => message.content).join('\n'));
    const result = results.shift();
    const content = result ? JSON.stringify(result) : '测试聊天返回';
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const baseLlm = await listen(gateway);
  const ops = new OpsRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const settings = new SettingsService(ops, { PEGAS_LLM_BASE_URL: baseLlm + '/v1' });
  const { server } = createApiServer({ config, tx, tasks, ops, settings,
    projects: new ProjectRepository(tx), executors: new ExecutorRegistry(), sse: new SseHub() });
  const api = await listen(server);
  try {
    writeFileSync(join(config.memoryDir, 'manual.md'), 'private manual fixture');
    writeFileSync(join(config.memoryDir, 'pinned.md'), 'private pinned fixture');
    await run({
      send: (body, path = '/v1/messages') => fetch(api + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
      }),
      model: (response) => { results.push(response); }, prompts, tasks, config,
    });
  } finally {
    server.close();
    gateway.close();
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function putTask(tasks: TaskRepository, id: string, status: Task['status'], title: string, activeRunId: string | null = null): Task {
  const now = new Date().toISOString();
  const task: Task = { id, title, status, activeRunId, projectId: null, intent: title, clarifiedGoal: null,
    workerProfile: 'general', executionMode: 'standard', executorId: 'mock', workspaceMode: { kind: 'none' },
    mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now };
  tasks.insertTask(task);
  return task;
}

describe('V3 route selection through the production messages endpoint', () => {
  it('keeps explicit readback and commands out of the model and leaves execution unchanged', async () => {
    await withRouterFixture(async ({ tasks, send, prompts }) => {
      const target = putTask(tasks, 'task-live', 'running', '检查索引', 'run-current');
      const response = await send({ text: '做到哪了？', taskId: target.id, expectedRunId: 'run-current' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        continued: false, reply: '「检查索引」执行中。', routerTrace: { stage: 0, finalAction: 'task_readback' },
      });
      const punctuation = await send({ text: '#task-live，做到哪了？' });
      expect(await punctuation.json()).toMatchObject({ continued: false, routerTrace: { finalAction: 'task_readback' } });
      const command = await send({ text: '/tasks', taskId: target.id });
      expect(await command.json()).toMatchObject({ routerTrace: { stage: 0, decision: { command: 'list_tasks' } } });
      const stale = await send({ text: '先补测试', taskId: target.id, expectedRunId: 'run-retired' });
      expect(stale.status).toBe(409);
      expect(tasks.getTask(target.id)?.activeRunId).toBe('run-current');
      expect(tasks.listPendingFollowUps(target.id)).toHaveLength(0);
      expect(prompts).toHaveLength(0);
    });
  });

  it('persists one clarification and replays its receipt while rejecting content changes', async () => {
    await withRouterFixture(async ({ tasks, send, model, prompts }) => {
      const text = '做到哪了？';
      model({ action: 'create_task', projectId: null, title: 'Check progress', goal: text, confidence: 0.99 });
      const response = await send({ text, clientMessageId: 'readback-message', mode: 'task' });
      const receipt = await response.json();
      expect(receipt).toMatchObject({ route: 'chat', task: null, clarificationId: expect.stringMatching(/^ev-/) });
      expect(tasks.getTimelineEventById(receipt.originEventId)?.content).toBe(text);
      expect(tasks.getTimelineEventById(receipt.clarificationId)?.metadata.routingClarification).toEqual({
        originEventId: receipt.originEventId, status: 'pending',
      });
      const repeated = await send({ text, clientMessageId: 'readback-message', mode: 'task' });
      expect(await repeated.json()).toEqual(receipt);
      expect((await send({ text: '改一件事', clientMessageId: 'readback-message' })).status).toBe(409);
      expect(prompts).toHaveLength(1);
      expect(tasks.listTasks()).toEqual([]);
    });
  });

  it('keeps original attachment metadata without sending filesystem paths or content to the router', async () => {
    await withRouterFixture(async ({ tasks, send, model, prompts }) => {
      const upload = await send({
        filename: '检查 结果.txt', mimeType: 'text/plain', base64: Buffer.from('fixture body stays local').toString('base64'),
      }, '/v1/uploads');
      expect(upload.status).toBe(201);
      const { attachment } = await upload.json();
      model({ action: 'create_task', projectId: null, title: '看一下', goal: 'Review', confidence: 0.6 });
      const response = await send({ text: '看一下？', attachments: [{ id: attachment.id, path: '/tmp/wrong-path' }] });
      const receipt = await response.json();
      expect(tasks.getTimelineEventById(receipt.originEventId)?.metadata.attachments).toMatchObject([
        { id: attachment.id, originalName: '检查 结果.txt', mimeType: 'text/plain' },
      ]);
      expect(prompts[0]).toContain('检查 结果.txt');
      expect(prompts[0]).not.toContain(attachment.path);
      expect(prompts[0]).not.toContain('fixture body stays local');
    });
  });

  it('commits one new task and a recoverable queued Run on concurrent replays', async () => {
    await withRouterFixture(async ({ tasks, send, model, config }) => {
      const decision = { action: 'create_task', projectId: null, title: '安排快递', goal: '安排今天寄件', confidence: 0.95 };
      model(decision);
      model(decision);
      const input = { text: '安排今天寄件', sourceChannel: 'telegram', externalMessageId: '10001' };
      const [a, b] = await Promise.all([send(input), send(input)]);
      expect([a.status, b.status]).toEqual([201, 201]);
      const receipt = await a.json();
      expect(await b.json()).toEqual(receipt);
      const [target] = tasks.listTasks();
      expect(tasks.listTasks()).toHaveLength(1);
      expect(target?.id).toBe(receipt.task.id);
      expect(tasks.listTimelineEvents(10, target!.id).filter((event) => event.kind === 'user_message')).toHaveLength(1);
      const run = tasks.getRun(target!.activeRunId!)!;
      expect(run.status).toBe('queued');
      expect(tasks.getTimelineEventById(receipt.originEventId)?.runId).toBe(run.id);
      const startRun = vi.fn();
      await recoverRoutedRun(config, tasks, { startRun }, run);
      expect(startRun).toHaveBeenCalledWith(target, run.id, undefined, [], 'human', { durableQueue: true });
    });
  });

  it('uses the three model decisions without legacy overrides and fails closed on low confidence or extra actions', async () => {
    await withRouterFixture(async ({ tasks, send, model, prompts }) => {
      model({ action: 'direct_reply', confidence: 0.99, reply: 'legacy output' });
      expect(await (await send({ text: '帮我看一下项目' })).json()).toMatchObject({ task: null, routerTrace: { finalAction: 'needs_confirmation' } });
      model({ action: 'create_task', projectId: null, confidence: 0.71, title: '测试', goal: '补测试' });
      expect(await (await send({ text: '加一个？' })).json()).toMatchObject({ task: null, routerTrace: { finalAction: 'needs_confirmation' } });
      expect(tasks.listTasks()).toHaveLength(0);
      model({ action: 'create_task', projectId: null, confidence: 0.94, title: '寄包裹', goal: '准备今天寄件' });
      const created = await send({ text: '请准备今天寄包裹' });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ task: { title: '寄包裹' }, routerTrace: { decision: { action: 'create_task' } } });
      model({ action: 'chat', confidence: 0.93 });
      expect(await (await send({ text: '聊聊快递为什么这么快' })).json()).toMatchObject({ route: 'chat', reply: '测试聊天返回' });
      expect(prompts.slice(0, 4).join('\n')).not.toContain('private manual fixture');
      expect(prompts.slice(0, 4).join('\n')).not.toContain('private pinned fixture');
      expect(tasks.listTasks()).toHaveLength(1);
    });
  });

  it('delivers an append to the selected task and rejects an out-of-snapshot task ID', async () => {
    await withRouterFixture(async ({ tasks, send, model }) => {
      const target = putTask(tasks, 'task-tests', 'running', '补单元测试', 'run-current');
      putTask(tasks, 'task-api', 'running', '清理接口', 'run-other');
      model({ action: 'continue_task', taskId: target.id, instruction: '再覆盖失败路径', confidence: 0.95 });
      const response = await send({ text: '再覆盖失败路径', deliveryIntent: 'append' });
      expect(await response.json()).toMatchObject({ queued: true, task: { id: target.id }, followUpMode: 'append' });
      expect(tasks.listPendingFollowUps(target.id)).toHaveLength(1);
      expect(tasks.listPendingFollowUps('task-api')).toHaveLength(0);
      model({ action: 'continue_task', taskId: 'task-invented', instruction: '继续', confidence: 0.99 });
      expect(await (await send({ text: '继续' })).json()).toMatchObject({ task: null, routerTrace: { finalAction: 'needs_confirmation' } });
    });
  });

  it('maps user delivery intent and application acceptance independently of the model', () => {
    const options = { hasAttachments: false, hasLiveHandle: true };
    expect(resolveContinueTransition({ status: 'running', mergedAt: null }, 'steer', options)).toBe('steer_running');
    expect(resolveContinueTransition({ status: 'running', mergedAt: null }, 'steer', { ...options, hasAttachments: true })).toBe('append_running');
    expect(resolveContinueTransition({ status: 'running', mergedAt: null }, 'supersede', { ...options, hasAttachments: true })).toBe('supersede_rerun');
    expect(resolveContinueTransition({ status: 'queued', mergedAt: null }, 'supersede', options)).toBe('append_queued');
    expect(resolveContinueTransition({ status: 'waiting_approval', mergedAt: null }, 'steer', options)).toBe('reject_paused');
    expect(resolveContinueTransition({ status: 'waiting_continue', mergedAt: null }, 'steer', options)).toBe('reject_paused');
    expect(resolveContinueTransition({ status: 'clarifying', mergedAt: null }, 'steer', options)).toBe('require_clarification_reply');
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      expect(resolveContinueTransition({ status, mergedAt: null }, 'steer', options)).toBe('reopen_in_place');
      expect(resolveContinueTransition({ status, mergedAt: 'accepted' }, 'steer', options)).toBe('spawn_derived_task');
    }
  });
});
