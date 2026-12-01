import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Run, Task } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { executeMetaDecision } from '../server/src/api/routes-message-meta.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function task(id: string, status: Task['status'], activeRunId: string | null = null): Task {
  const now = new Date().toISOString();
  return {
    id, projectId: null, title: `Task ${id}`, intent: 'Test task', clarifiedGoal: 'Test task',
    workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard', executorId: 'mock',
    status, mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], activeRunId, createdAt: now, updatedAt: now,
  };
}

function run(taskId: string, id: string, status: Run['status']): Run {
  const now = new Date().toISOString();
  return {
    id, taskId, executorId: 'mock', executionMode: 'standard', status, pgid: null, leaseExpiresAt: null,
    branchName: null, worktreePath: null, worktreeCleanedAt: null, executorSessionRef: null,
    contextSnapshotPath: null, summary: null, errorMessage: null, startedAt: now, finishedAt: null, createdAt: now,
  };
}

describe('Router-to-Worker dispatch closure', () => {
  it('executes /tasks and /stop and closes paused Runs when stopping', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-router-dispatch-'));
    dirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'test-token', PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const ops = new OpsRepository(tx);
    const settings = new SettingsService(ops, {});
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const executors = new ExecutorRegistry();
    executors.register(new MockExecutorAdapter());
    const sse = new SseHub();
    const runManager = new RunManager(config, projects, tasks, ops, executors, sse);
    const { server } = createApiServer({ config, tx, ops, settings, projects, tasks, executors, runManager, sse });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
    try {
      const paused = task('task-paused', 'waiting_approval', 'run-paused');
      tasks.insertTask(paused);
      tasks.insertRun(run(paused.id, 'run-paused', 'waiting_approval'));
      const list = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ text: '/tasks' }) });
      expect(list.status).toBe(200);
      expect((await list.json()).reply).toContain('task-paused');

      const stop = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ text: '/stop' }) });
      expect(stop.status).toBe(200);
      expect((await stop.json()).reply).toContain('已停止 1 个活跃任务');
      expect(tasks.getTask(paused.id)?.status).toBe('cancelled');
      expect(tasks.listRunsByTask(paused.id)[0]?.status).toBe('cancelled');

      const telegramBody = JSON.stringify({ text: '/team telegram duplicate check', sourceChannel: 'telegram', externalMessageId: 'tg-in-500', dedupeKey: 'tg:500' });
      const firstTelegram = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: telegramBody });
      expect(firstTelegram.status).toBe(201);
      const created = await firstTelegram.json();
      const duplicateTelegram = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body: telegramBody });
      expect(duplicateTelegram.status).toBe(200);
      expect(await duplicateTelegram.json()).toMatchObject({ task: { id: created.task.id }, continued: false });
      expect(tasks.listTasks().filter((item) => item.title === 'telegram duplicate check')).toHaveLength(1);
    } finally {
      server.close();
      tx.close();
    }
  });

  it('keeps approval and budget-paused tasks behind their decision cards', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-router-paused-'));
    dirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'test-token', PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const ops = new OpsRepository(tx);
    const settings = new SettingsService(ops, {});
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const executors = new ExecutorRegistry();
    executors.register(new MockExecutorAdapter());
    const sse = new SseHub();
    const runManager = new RunManager(config, projects, tasks, ops, executors, sse);
    const { server } = createApiServer({ config, tx, ops, settings, projects, tasks, executors, runManager, sse });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
    try {
      for (const status of ['waiting_approval', 'waiting_continue'] as const) {
        const target = task(`task-${status}`, status, `run-${status}`);
        tasks.insertTask(target);
        tasks.insertRun(run(target.id, target.activeRunId!, 'waiting_approval'));
        const response = await fetch(`${base}/v1/messages`, {
          method: 'POST', headers,
          body: JSON.stringify({
            text: '继续', sourceChannel: 'telegram', externalMessageId: 'tg-user-101', dedupeKey: 'tg:201', replyToTaskId: target.id,
          }),
        });
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.continued).toBe(false);
        expect(body.reply).toContain(status === 'waiting_approval' ? '审批卡' : '预算上限');
        expect(tasks.findTaskIdByExternalMessage('telegram', 'tg-user-101')).toBe(target.id);
        tasks.updateTimelineExternalMessage(body.originEventId, `tg-bot-${status}`);
        expect(tasks.findTaskIdByExternalMessage('telegram', `tg-bot-${status}`)).toBe(target.id);
        expect(tasks.getTask(target.id)?.status).toBe(status);
        expect(tasks.listRunsByTask(target.id)).toHaveLength(1);
      }
      const approvalReopen = await fetch(`${base}/v1/tasks/task-waiting_approval/reopen`, {
        method: 'POST', headers, body: JSON.stringify({}),
      });
      expect(approvalReopen.status).toBe(409);
    } finally {
      server.close();
      tx.close();
    }
  });

  it('uses the Stage 0 title for /team tasks', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-router-team-'));
    dirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'test-token', PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const ops = new OpsRepository(tx);
    const settings = new SettingsService(ops, {});
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const executors = new ExecutorRegistry();
    executors.register(new MockExecutorAdapter());
    const { server } = createApiServer({ config, tx, ops, settings, projects, tasks, executors, sse: new SseHub() });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const response = await fetch(`${base}/v1/messages`, {
        method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
        body: JSON.stringify({ text: '/team inspect dispatch flow' }),
      });
      expect(response.status).toBe(201);
      expect((await response.json()).task).toMatchObject({ title: 'inspect dispatch flow', executionMode: 'team' });
    } finally {
      server.close();
      tx.close();
    }
  });

  it('surfaces low-confidence confirmation, honors direct replies and fails closed on malformed JSON', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-router-stage1-'));
    dirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'test-token', PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const ops = new OpsRepository(tx);
    const settings = new SettingsService(ops, {});
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const now = new Date().toISOString();
    projects.upsert({
      id: 'proj-alpha', name: 'Alpha', description: '', workspacePaths: [], worktreeBootstrapCmd: null,
      defaultExecutor: 'mock', mergePolicy: 'manual', allowedConnectionIds: [], archivedAt: null, createdAt: now, updatedAt: now,
    });
    let routerContent = '{"action":"route_to_chat","confidence":0.95}';
    let queuedResponses: string[] = [];
    let routerRequests = 0;
    const gateway = createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume request */ }
      routerRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: queuedResponses.shift() ?? routerContent } }] }));
    });
    const { server } = createApiServer({ config, tx, ops, settings, projects, tasks, executors: new ExecutorRegistry(), sse: new SseHub() });
    await Promise.all([gateway, server].map((instance) => new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve))));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`;
    const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
    try {
      const settingsResponse = await fetch(`${base}/v1/settings`, {
        method: 'PUT', headers,
        body: JSON.stringify({
          providers: [{ id: 'router', name: 'Router', baseUrl: gatewayUrl, defaultModel: 'router-model', apiKey: 'test-key' }],
          activeRouterProviderId: 'router', model: 'router-model',
        }),
      });
      expect(settingsResponse.status).toBe(200);
      const post = (text: string) => fetch(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ text }) });

      routerContent = JSON.stringify({
        action: 'create_task', projectId: 'proj-alpha', title: 'candidate', clarifiedGoal: 'candidate',
        workerProfile: 'coding', workspaceHint: { kind: 'none' }, confidence: 0.3,
      });
      const confirmation = await post('Alpha 项目帮我修复登录问题');
      expect(confirmation.status).toBe(200);
      expect(await confirmation.json()).toMatchObject({ route: 'chat', routerTrace: { finalAction: 'needs_confirmation' } });
      expect(tasks.listTasks()).toHaveLength(0);

      routerContent = JSON.stringify({ action: 'direct_reply', reply: 'Router 的直接回复', confidence: 0.99 });
      const direct = await post('直接回复测试');
      expect((await direct.json()).reply).toBe('Router 的直接回复');

      routerRequests = 0;
      queuedResponses = ['not valid json', 'still not valid json'];
      const parseFailure = await post('请帮我测试解析错误时是否误建任务');
      expect((await parseFailure.json())).toMatchObject({ route: 'chat', routerTrace: { finalAction: 'needs_confirmation' } });
      expect(routerRequests).toBe(2);
      expect(tasks.listTasks()).toHaveLength(0);

      routerContent = '{"action":"route_to_chat","confidence":0.95}';
      const projectContextOnly = await post('@Alpha 今天真冷');
      expect((await projectContextOnly.json()).route).toBe('chat');
      expect(tasks.listTasks()).toHaveLength(0);
    } finally {
      server.close();
      gateway.close();
      tx.close();
    }
  });

  it('tracks Telegram reply external IDs separately from inbound dedupe and records project_reassigned', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-rt07-meta-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const alwaysOn = new AlwaysOnRepository(tx);
    const sse = new SseHub();
    const now = new Date().toISOString();
    projects.upsert({
      id: 'proj-target', name: 'TargetRepo', description: '',
      workspacePaths: [{ alias: 'main', path: dir, isPrimary: true }],
      worktreeBootstrapCmd: null, defaultExecutor: 'mock', mergePolicy: 'manual',
      allowedConnectionIds: [], archivedAt: null, createdAt: now, updatedAt: now,
    });
    tasks.insertTask({
      id: 'task-move', projectId: null, title: 'Move me', intent: 'move', clarifiedGoal: 'move',
      workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
      executorId: 'mock', status: 'completed', mergedAt: null, reopenedCount: 0,
      upstreamTaskIds: [], activeRunId: null, createdAt: now, updatedAt: now,
    });
    alwaysOn.recordSentExternalReply('task-move', 'tg-bot-msg-99', '已派发到任务');
    expect(alwaysOn.findTaskIdByExternalMessage('tg-bot-msg-99')).toBe('task-move');

    const msg = await executeMetaDecision({ projects, tasks, sse } as never, 'reassign_project', 'task-move', 'proj-target');
    expect(msg).toContain('TargetRepo');
    const moved = tasks.getTask('task-move')!;
    expect(moved.projectId).toBe('proj-target');
    expect(moved.workspaceMode).toEqual({ kind: 'directory', targetPath: dir });
    expect(tasks.listTimelineEvents(10, 'task-move').some((e) => e.kind === 'project_reassigned')).toBe(true);
    tx.close();
  });
});
