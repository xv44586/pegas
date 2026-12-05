import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouterDecisionSchema, type Run, type Task } from '../packages/contracts/src/index.js';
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
  it('rejects conflicting and ambiguous task references before dispatch through HTTP', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-router-targets-'));
    dirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const projects = new ProjectRepository(tx);
    const { server } = createApiServer({ config, tx, projects, tasks, executors: new ExecutorRegistry(), sse: new SseHub() });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
    const send = (body: { text: string; taskId?: string }) => fetch(`${base}/v1/messages`, {
      method: 'POST', headers, body: JSON.stringify({ ...body, mode: 'task' }),
    });

    try {
      for (let i = 0; i < 25; i += 1) tasks.insertTask(task(`task-recent-${i}`, 'completed'));
      for (const id of ['task-old-a', 'task-old-b']) {
        tasks.insertTask({ ...task(id, 'completed'), title: '财务月报', updatedAt: '2026-01-01T00:00:00Z' });
      }
      for (const [body, code] of [
        [{ text: '#月报 补一个对照', taskId: 'task-recent-1' }, 'task_target_ambiguous'],
        [{ text: '#task-old-a 补一个对照', taskId: 'task-recent-1' }, 'task_target_conflict'],
        [{ text: '#task-missing 补一个对照' }, 'task_target_missing'],
      ] as const) {
        const response = await send(body);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: code });
      }
      expect(tasks.listTasks(50)).toHaveLength(27);
      expect(tasks.listTimelineEvents()).toEqual([]);
      expect(tasks.listRunsByTask('task-old-a')).toEqual([]);
      const explicit = await send({ text: '#task-old-a 补一个对照' });
      expect(explicit.status).toBe(200);
      expect(await explicit.json()).toMatchObject({
        continued: true,
        task: { id: 'task-old-a' },
        routerTrace: { stage: 0 },
      });
      expect(tasks.listTimelineEvents().map((event) => event.taskId)).toEqual(['task-old-a']);
    } finally {
      server.close();
      tx.close();
    }
  });

  it('rechecks the full task reference when a message waits for the router', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-router-target-race-'));
    dirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const gatewayStarted = Promise.withResolvers<void>();
    const releaseGateway = Promise.withResolvers<void>();
    const firstTargetLookup = Promise.withResolvers<void>();
    let calls = 0;
    const gateway = createServer(async (request, response) => {
      request.resume();
      calls += 1;
      gatewayStarted.resolve();
      await releaseGateway.promise;
      const content = JSON.stringify({ action: 'direct_reply', reply: '收到', confidence: 0.95 });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const settings = new SettingsService(ops, { PEGAS_LLM_BASE_URL: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1` });
    const { server } = createApiServer({
      config, tx, ops, settings, tasks, projects: new ProjectRepository(tx), executors: new ExecutorRegistry(), sse: new SseHub(),
    });
    const lookup = tasks.findTasksForReference.bind(tasks);
    vi.spyOn(tasks, 'findTasksForReference').mockImplementation((reference) => {
      const result = lookup(reference);
      firstTargetLookup.resolve();
      return result;
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = (text: string) => fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(3000),
    });
    try {
      const first = send('你好');
      await gatewayStarted.promise;
      const second = send('#月报 补一个对照');
      await firstTargetLookup.promise;
      for (let i = 0; i < 22; i += 1) tasks.insertTask(task(`task-filler-${i}`, 'completed'));
      tasks.insertTask({ ...task('task-current', 'completed'), title: '财务月报' });
      tasks.insertTask({ ...task('task-old', 'completed'), title: '财务月报', updatedAt: '2026-01-01T00:00:00Z' });
      releaseGateway.resolve();
      expect((await first).status).toBe(200);
      const result = await second;
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ error: 'task_target_ambiguous' });
      expect(tasks.getTask('task-current')?.reopenedCount).toBe(0);
      expect(calls).toBe(1);
    } finally {
      releaseGateway.resolve();
      await Promise.all([server, gateway].map((listener) => new Promise<void>((resolve) => listener.close(() => resolve()))));
      tx.close();
    }
  });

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
    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });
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

      const telegramBody = JSON.stringify({ text: 'telegram duplicate check', mode: 'task', sourceChannel: 'telegram', externalMessageId: 'tg-in-500', dedupeKey: 'tg:500' });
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
    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });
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

  it('rejects retired Team commands and the old bus while retaining historical Task and Run data', async () => {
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
    const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
    const post = (path: string, body: object) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
    try {
      const history = { ...task('task-team-history', 'running', 'run-team-history'), executionMode: 'team' as const };
      tasks.insertTask(history);
      tasks.insertRun({ ...run(history.id, history.activeRunId!, 'running'), executionMode: 'team' });
      for (const [path, body] of [
        ['/v1/messages', { text: '/team inspect dispatch flow' }],
        ['/v1/messages', { mode: 'task', text: ' /TEAM\tinspect dispatch flow ' }],
        ['/v1/messages', { mode: 'chat', text: '/team' }],
        [`/v1/tasks/${history.id}/steer`, { instruction: '/team split this work' }],
        [`/v1/tasks/${history.id}/handback`, { message: '/team split this work', reason: 'fixture' }],
      ] as const) {
        const rejected = await post(path, body);
        expect(rejected.status, path).toBe(410);
        expect(await rejected.json()).toMatchObject({ error: 'team_command_retired' });
      }
      expect(tasks.listTasks()).toHaveLength(1);
      expect(tasks.listTimelineEvents()).toEqual([]);

      const detail = await fetch(`${base}/v1/tasks/${history.id}`, { headers });
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({
        task: { id: history.id, executionMode: 'team', activeRunId: 'run-team-history' },
        runs: [{ id: 'run-team-history', executionMode: 'team' }],
      });
      tasks.writeAheadQueuedRun(history, 'run-new');
      expect(tasks.listRunsByTask(history.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'run-team-history', executionMode: 'team' }),
        expect.objectContaining({ id: 'run-new', executionMode: 'standard' }),
      ]));
      expect(tasks.getTask(history.id)?.executionMode).toBe('team');
      expect(RouterDecisionSchema.safeParse({
        action: 'create_task', projectId: null, title: 'Former model output', executionMode: 'team', confidence: 1,
      }).success).toBe(false);
      const regular = await post('/v1/messages', { mode: 'task', text: 'Document the old /team command' });
      expect(regular.status).toBe(201);
      expect(await regular.json()).toMatchObject({ task: { executionMode: 'standard' } });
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

      routerContent = JSON.stringify({
        action: 'create_task', projectId: 'proj-alpha', title: '修复登录问题', clarifiedGoal: '修复登录问题',
        workerProfile: 'coding', workspaceHint: { kind: 'none' }, confidence: 0.99,
      });
      const regular = await post('Alpha 项目帮我修复登录问题');
      expect(regular.status).toBe(201);
      const result = await regular.json() as { task: Task };
      expect(tasks.getTask(result.task.id)).toMatchObject({ workerProfile: 'coding', executionMode: 'standard' });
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
