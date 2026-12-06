import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProjectSchema, type Task } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { refreshRoutingReceipt, routingClarificationKey } from '../server/src/api/routes-v3-clarification.js';
import { bindTelegramTaskAccount, telegramAccount } from '../server/src/channels/telegram/account.js';
import { routeTelegramUpdate, scopedTelegramMessage } from '../server/src/channels/telegram/routing.js';
import type { TelegramBotChannel, TelegramUpdate } from '../server/src/channels/telegram/bot.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import type { PegasConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { PureRouterService } from '../server/src/domain/router-service.js';
import { resolveContinueTransition } from '../server/src/domain/task-transition.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { recordWorkerApproval } from '../server/src/executor/run-approval.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { parkWorkerClarification, workerQuestionKey } from '../server/src/executor/worker-clarification.js';
import { recoverRoutedRun, recoverRoutedSteers } from '../server/src/scheduler/routed-message-runs.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type ModelResult = object | ((prompt: string, headers: IncomingHttpHeaders) => object | Promise<object>);
type TelegramFixtureMessage = { id: number; text: string; replyTo?: number; sender?: number; account?: string;
  photo?: NonNullable<TelegramUpdate['message']>['photo']; receivePhoto?: TelegramBotChannel['receivePhoto'] };

async function withRouterFixture(run: (fixture: {
  send: (body: Record<string, unknown>, path?: string, trusted?: boolean, signal?: AbortSignal) => Promise<Response>;
  model: (response: ModelResult) => void;
  prompts: string[];
  tasks: TaskRepository;
  projects: ProjectRepository;
  config: PegasConfig;
  tx: TransactionManager;
  ops: OpsRepository;
  telegram: (message: TelegramFixtureMessage) => Promise<void>;
  telegramReplies: string[];
  setModelSettings: (patch: Parameters<SettingsService['update']>[0]) => Promise<Response>;
  restartApi: (run: (send: (body: Record<string, unknown>) => Promise<Response>) => Promise<void>) => Promise<void>;
}) => Promise<void>, wireWorker = false) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-v3-router-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(config.dbPath);
  const prompts: string[] = [];
  const results: ModelResult[] = [];
  const gateway = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk.toString();
    const json = JSON.parse(body) as { messages: Array<{ content: string }> };
    const prompt = json.messages.map((message) => message.content).join('\n');
    prompts.push(prompt);
    const next = results.shift();
    const result = typeof next === 'function' ? await next(prompt, request.headers) : next;
    const content = result ? JSON.stringify(result) : '测试聊天返回';
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const baseLlm = await listen(gateway);
  const ops = new OpsRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const projects = new ProjectRepository(tx);
  const alwaysOn = new AlwaysOnRepository(tx);
  const ingressToken = randomUUID();
  const settings = new SettingsService(ops, { PEGAS_LLM_BASE_URL: baseLlm + '/v1' });
  const executors = new ExecutorRegistry();
  const sse = new SseHub();
  const runManager = wireWorker ? new RunManager({ stores: { projects, tasks, ops }, runtime: { config, executors }, control: { sse } }) : undefined;
  const { server } = createApiServer({ config, tx, tasks, ops, settings, alwaysOn, telegramIngressToken: ingressToken,
    projects, executors, sse, runManager });
  const api = await listen(server);
  config.port = (server.address() as AddressInfo).port;
  const telegramReplies: string[] = [];
  try {
    writeFileSync(join(config.memoryDir, 'manual.md'), 'private manual fixture');
    writeFileSync(join(config.memoryDir, 'pinned.md'), 'private pinned fixture');
    await run({
      send: (body, path = '/v1/messages', trusted = true, signal) => fetch(api + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json',
          ...(trusted ? { 'x-pegas-telegram-ingress': ingressToken } : {}) },
        body: JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]),
      }),
      setModelSettings: (patch) => fetch(api + '/v1/settings', {
        method: 'PUT', headers: { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json' },
        body: JSON.stringify(patch), signal: AbortSignal.timeout(5_000),
      }),
      restartApi: async (check) => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const reopened = new TransactionManager(config.dbPath);
        const nextOps = new OpsRepository(reopened);
        const nextSettings = new SettingsService(nextOps, { PEGAS_LLM_BASE_URL: baseLlm + '/v1' });
        const next = createApiServer({ config, tx: reopened, tasks: new TaskRepository(reopened, new PrivacyMasker()), ops: nextOps,
          settings: nextSettings, projects: new ProjectRepository(reopened), executors, sse: new SseHub() }).server;
        try {
          const url = await listen(next);
          await check((body) => fetch(url + '/v1/messages', {
            method: 'POST', headers: { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
          }));
        } finally {
          await new Promise<void>((resolve) => next.close(() => resolve()));
          reopened.close();
        }
      },
      model: (response) => { results.push(response); }, prompts, tasks, projects, config, tx, ops, telegramReplies,
      telegram: (message) => routeTelegramUpdate({ config, tasks, alwaysOn, ops, ingressToken,
        ...(message.account ? { telegramOwnerId: 42, isCurrentTelegram: () => true } : {}),
      }, {
        account: message.account, receivePhoto: message.receivePhoto,
        async sendText(text) { telegramReplies.push(text); return 100 + telegramReplies.length; },
      }, { update_id: message.id, message: {
        message_id: message.id, chat: { id: 42, type: 'private' }, from: { id: message.sender ?? 42 },
        ...(message.photo ? { photo: message.photo, caption: message.text } : { text: message.text }),
        reply_to_message: message.replyTo === undefined ? undefined : { message_id: message.replyTo },
      } }),
    });
  } finally {
    server.close();
    gateway.close();
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function putTask(tasks: TaskRepository, id: string, status: Task['status'], title: string, activeRunId: string | null = null, projectId: string | null = null): Task {
  const now = new Date().toISOString();
  const task: Task = { id, title, status, activeRunId, projectId, intent: title, clarifiedGoal: null,
    workerProfile: 'general', executionMode: 'standard', executorId: 'mock', workspaceMode: { kind: 'none' },
    mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now };
  tasks.insertTask(task);
  return task;
}

describe('V3 route selection through the production messages endpoint', () => {
  it('rejects a retired Team command before classifying, starting, or appending work', async () => {
    await withRouterFixture(async ({ send, tasks, prompts, telegram, telegramReplies }) => {
      const active = putTask(tasks, 'task-active', 'running', '当前事项', 'run-active');
      for (const body of [
        { text: '/team' },
        { text: '/team\n进行评审', mode: 'task' },
        { text: '/team 把这个拆开', taskId: active.id, deliveryIntent: 'append' },
      ]) {
        const rejected = await send(body);
        expect(rejected.status).toBe(410);
        expect(await rejected.json()).toMatchObject({ error: 'team_command_retired' });
      }
      await telegram({ id: 880, text: '/team@PegasBot 运行一个团队' });
      await telegram({ id: 880, text: '/team@PegasBot 运行一个团队' });
      expect(telegramReplies).toEqual([expect.stringContaining('团队模式已下线')]);
      expect(tasks.listTasks()).toHaveLength(1);
      expect(tasks.listRunsByTask(active.id)).toEqual([]);
      expect(tasks.listTimelineEvents()).toEqual([]);
      expect(prompts).toEqual([]);
    });
  });

  it.each([
    { mode: 'plain text', bound: false, withPhoto: false },
    { mode: 'a bound reply', bound: true, withPhoto: false },
    { mode: 'an attached photo', bound: false, withPhoto: true },
  ])('recovers an undelivered Telegram receipt for a retired command with $mode', async ({ bound, withPhoto }) => {
    await withRouterFixture(async ({ send, tasks, ops, prompts, telegram, telegramReplies }) => {
      const account = 'fixture-telegram-account';
      const externalMessageId = scopedTelegramMessage(42, 881, account);
      const text = '/team 请处理已派发的事项';
      const task = putTask(tasks, 'task-accepted-team', 'queued', '此前已经派发的事项', 'run-prior');
      if (bound) tasks.writeAheadQueuedRun(task, 'run-earlier');
      tasks.writeAheadQueuedRun(task, 'run-prior');
      const at = '2026-12-04T12:00:00.000Z';
      if (bound) tasks.insertTimelineEvent({
        id: 'earlier-telegram-delivery', taskId: task.id, runId: 'run-earlier', sourceChannel: 'telegram',
        externalMessageId: scopedTelegramMessage(42, 700, account), kind: 'assistant_reply',
        content: '此前的交付。', steerConsumedByRunId: null, metadata: {}, createdAt: at,
      });
      tasks.insertTimelineEvent({
        id: 'accepted-telegram-message', taskId: task.id, runId: 'run-prior', sourceChannel: 'telegram',
        externalMessageId, kind: 'user_message', content: text, steerConsumedByRunId: null, metadata: {}, createdAt: at,
      });
      const replyToTaskId = bound ? task.id : null;
      const expectedRunId = bound ? 'run-earlier' : undefined;
      const attachment = { id: 'saved-photo' };
      const attachments = withPhoto ? [attachment] : [];
      const key = routingClarificationKey('telegram:42', externalMessageId, {
        text, mode: 'auto', taskId: null, replyToTaskId, expectedRunId, deliveryIntent: 'steer', attachments: attachments.map(({ id }) => id),
      })!;
      const stored = { fingerprint: key.fingerprint, receipt: { statusCode: 201, body: {
        route: 'task', task, reply: null, originEventId: 'accepted-telegram-message', routerTrace: { finalAction: 'create_task' },
      } } };
      ops.setKv(key.key, stored);
      const payload = { text, mode: 'auto', sourceChannel: 'telegram', telegramChatId: '42',
        externalMessageId, replyToTaskId, expectedRunId, attachments };
      expect((await send(payload, undefined, false)).status).toBe(403);
      const replay = await send(payload);
      expect(replay.status).toBe(201);
      expect(await replay.json()).toMatchObject({ task: { id: task.id } });

      const receivePhoto = vi.fn<TelegramBotChannel['receivePhoto']>(async (_photo, messageId) => messageId === 881 ? attachment : undefined);
      const update = { id: 881, text, account, replyTo: bound ? 700 : undefined,
        ...(withPhoto ? { photo: [{ file_id: 'fixture-photo' }], receivePhoto } : {}),
      };
      const marker = `telegram.routing.sent.${externalMessageId}`;
      expect(ops.getKv(marker)).toBeNull();
      if (bound) {
        await telegram({ ...update, text: '/team 伪造的新内容' });
        expect(telegramReplies).toEqual([expect.stringContaining('同一消息标识已用于另一条消息')]);
        expect(ops.getKv(marker)).toBeNull();
      }
      const before = telegramReplies.length;
      await telegram(update);
      await telegram(update);
      expect(telegramReplies.slice(before)).toEqual([expect.stringContaining('此前已经派发的事项')]);
      expect(ops.getKv(marker)).toBe(101 + before);
      expect(ops.getKv(key.key)).toEqual(stored);
      if (withPhoto) {
        await telegram({ ...update, id: 882 });
        expect(telegramReplies[1]).toContain('团队模式已下线');
        expect(receivePhoto).toHaveBeenCalledTimes(2);
        for (const call of receivePhoto.mock.calls) expect(call[3]).toEqual({ cachedOnly: true });
      }
      expect(tasks.listTasks()).toHaveLength(1);
      expect(tasks.listRunsByTask(task.id)).toHaveLength(bound ? 2 : 1);
      expect(tasks.listTimelineEvents()).toHaveLength(bound ? 2 : 1);
      expect(prompts).toEqual([]);
    });
  });

  it('keeps the requested workspace policy when an accepted task or append waits in the queue', async () => {
    await withRouterFixture(async ({ send, model, prompts, tasks, projects, ops, config, setModelSettings }) => {
      const routerDecision = Promise.withResolvers<object>();
      model(() => routerDecision.promise);
      expect((await setModelSettings({ approvalPolicy: 'read_only' })).status).toBe(200);
      const request = send({ text: '整理本轮测试结果', clientMessageId: 'queue-policy' });
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
      expect((await setModelSettings({ approvalPolicy: 'workspace_auto' })).status).toBe(200);
      routerDecision.resolve({ action: 'create_task', projectId: null, title: '整理测试结果', goal: '只读分析', confidence: 0.98 });
      const response = await request;
      expect(response.status).toBe(201);
      const task = (await response.json()).task as Task;
      const runId = task.activeRunId!;
      expect(ops.getKv(`run.workspace_policy.${runId}`)).toBe('read_only');

      expect((await setModelSettings({ approvalPolicy: 'ask' })).status).toBe(200);
      const append = await send({ text: '补充核对通过的用例', taskId: task.id, expectedRunId: runId, deliveryIntent: 'append' });
      expect(append.status).toBe(200);
      const appendOrigin = tasks.getTimelineEventById((await append.json()).originEventId);
      expect(appendOrigin?.metadata.workspacePolicy).toBe('ask');
      expect((await setModelSettings({ approvalPolicy: 'workspace_auto' })).status).toBe(200);

      const settings = new SettingsService(ops, {});
      tasks.updateTaskExecutor(task.id, 'pi');
      const registry = new ExecutorRegistry();
      const effective = new Map<string, unknown>();
      registry.register({ id: 'pi', async healthCheck() { return { ok: true }; }, async startRun(req) {
        effective.set(req.runId, req.approvalPolicy);
        return { pgid: 1, async cancel() {}, async steer() {}, async resolveApproval() {},
          async *events() { yield { type: 'completed', summary: 'Inspected fixture.' } as const; } };
      } });
      const manager = new RunManager({
        stores: { projects, tasks, ops, settings },
        runtime: { config, executors: registry },
        control: { sse: new SseHub() },
      });
      await recoverRoutedRun(config, tasks, manager, tasks.getRun(runId)!, ops);
      const second = await vi.waitFor(() => {
        const latest = tasks.getTask(task.id);
        const activeRunId = latest?.activeRunId;
        expect(activeRunId).toBeTruthy();
        expect(activeRunId).not.toBe(runId);
        expect(tasks.getRun(activeRunId!)?.status, JSON.stringify(tasks.listRunsByTask(task.id).map(run => run.errorMessage))).toBe('succeeded');
        expect(manager.activeCount()).toBe(0);
        return activeRunId!;
      });
      expect(Object.fromEntries(effective)).toEqual({ [runId]: 'read_only', [second]: 'ask' });
      expect(ops.getKv(`run.workspace_policy.${second}`)).toBe('ask');
    });
  });

  it('keeps one automatic routing queue across model settings changes', async () => {
    await withRouterFixture(async ({ send, model, prompts, tasks, tx, setModelSettings }) => {
      const decision = Promise.withResolvers<object>();
      model(() => decision.promise);
      model({ action: 'chat', confidence: 0.98 });
      const enqueue = vi.spyOn(PureRouterService.prototype, 'enqueueV3');
      const request = { text: '做一份确认清单', clientMessageId: 'router-settings-replay' };
      const original = send(request);
      let replay!: Promise<Response>;
      try {
        await vi.waitFor(() => expect(prompts).toHaveLength(1));
        expect((await setModelSettings({ routerModel: 'secondary-model' })).status).toBe(200);
        replay = send(request);
        await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
      } finally {
        decision.resolve({ action: 'create_task', projectId: null, title: '确认清单', goal: request.text, confidence: 0.98 });
        enqueue.mockRestore();
      }
      const [first, second] = await Promise.all([original, replay]);
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(await first.json()).toEqual(await second.json());
      expect(prompts).toHaveLength(1);
      expect(tasks.listTasks()).toHaveLength(1);
      expect(tx.db.prepare('SELECT source FROM usage_records').all()).toEqual([{ source: 'router' }]);
    });
  });

  it('uses new Router credentials and headers even when the selected model stays the same', async () => {
    await withRouterFixture(async ({ send, model, setModelSettings }) => {
      const checks: boolean[] = [];
      const configureAndRoute = async (patch: Parameters<SettingsService['update']>[0], auth: string | undefined, header: string) => {
        expect((await setModelSettings(patch)).status).toBe(200);
        model((_prompt, used) => {
          checks.push(used.authorization === auth && used['x-probe-lane'] === header);
          return { action: 'create_task', projectId: null, title: '备忘', goal: '整理清单', confidence: 0.98 };
        });
        expect((await send({ text: '整理一份清单 ' + checks.length })).status).toBe(201);
      };
      const original = 'old-' + 'X'.repeat(8);
      const rotated = 'new-' + 'Y'.repeat(8);
      await configureAndRoute({ apiKey: original, customHeaders: { 'x-probe-lane': 'one' } }, 'Bearer ' + original, 'one');
      await configureAndRoute({ apiKey: rotated }, 'Bearer ' + rotated, 'one');
      await configureAndRoute({ customHeaders: { 'x-probe-lane': 'two' } }, 'Bearer ' + rotated, 'two');
      await configureAndRoute({ authMode: 'none' }, undefined, 'two');
      expect(checks).toEqual([true, true, true, true]);
    });
  });

  it('coalesces concurrent explicit chat requests before calling the model or recording usage', async () => {
    await withRouterFixture(async ({ send, model, prompts, tasks, tx }) => {
      const completion = Promise.withResolvers<object>();
      model(() => completion.promise);
      const message = { text: '聊聊昨天的安排', mode: 'chat', clientMessageId: 'one-chat' };
      const original = send(message);
      let duplicate: Promise<Response> | undefined;
      try {
        await vi.waitFor(() => expect(prompts).toHaveLength(1));
        duplicate = send(message);
        const conflict = await send({ ...message, text: '另一条消息' });
        expect.soft(conflict.status).toBe(409);
      } finally {
        completion.resolve({ greeting: '昨天安排得不错。' });
      }
      const [first, repeated] = await Promise.all([original, duplicate!]);
      expect(first.status).toBe(200);
      expect(repeated.status).toBe(200);
      expect(await repeated.json()).toEqual(await first.json());
      expect(prompts).toHaveLength(1);
      expect(tasks.listTimelineEvents(10)).toHaveLength(2);
      expect(tx.db.prepare("SELECT COUNT(*) AS count FROM usage_records WHERE source = 'chat'").get()).toEqual({ count: 1 });
    });
  });

  it.each(['usage insert', 'ignored reply insert'] as const)('keeps chat settlement atomic after a failure in %s', async (failure) => {
    await withRouterFixture(async ({ send, prompts, tasks, tx, restartApi }) => {
      const message = { text: '聊聊今天的安排', mode: 'chat', clientMessageId: 'failed-chat-commit' };
      tx.db.exec(failure === 'usage insert'
        ? `CREATE TEMP TRIGGER fail_chat_usage BEFORE INSERT ON usage_records
          WHEN NEW.source = 'chat' BEGIN SELECT RAISE(ABORT, 'fixture chat usage write failed'); END`
        : `CREATE TEMP TRIGGER skip_chat_reply BEFORE INSERT ON timeline_events
          WHEN NEW.kind = 'assistant_reply' BEGIN SELECT RAISE(IGNORE); END`);
      expect((await send(message)).status).toBe(500);
      expect(prompts).toHaveLength(1);
      expect(tasks.listTimelineEvents(10)).toEqual([]);
      expect(tx.db.prepare('SELECT COUNT(*) AS count FROM usage_records').get()).toEqual({ count: 0 });

      await restartApi(async (resend) => {
        const repeated = await resend(message);
        expect(repeated.status).toBe(409);
        expect(await repeated.json()).toMatchObject({ error: 'chat_reply_interrupted' });
        expect(prompts).toHaveLength(1);

        const newChat = await resend({ ...message, clientMessageId: 'new-chat-attempt' });
        expect(newChat.status).toBe(200);
        expect(await newChat.json()).toMatchObject({ reply: '测试聊天返回' });
        expect(prompts).toHaveLength(2);
      });
      expect(tasks.listTimelineEvents(10)).toHaveLength(2);
      expect(tx.db.prepare('SELECT COUNT(*) AS count FROM usage_records').get()).toEqual({ count: 1 });
    });
  });

  it('completes a claimed chat after its original client disconnects', async () => {
    await withRouterFixture(async ({ send, model, prompts, tx }) => {
      const completion = Promise.withResolvers<object>();
      model(() => completion.promise);
      const client = new AbortController();
      const message = { text: '简单聊一句', mode: 'chat', clientMessageId: 'lost-chat-connection' };
      const original = send(message, undefined, true, client.signal);
      try {
        await vi.waitFor(() => expect(prompts).toHaveLength(1));
        client.abort();
        await expect(original).rejects.toMatchObject({ name: 'AbortError' });
      } finally {
        completion.resolve({ greeting: '已经回复。' });
      }
      const result = await send(message);
      expect(await result.json()).toMatchObject({ reply: '{"greeting":"已经回复。"}' });
      expect(prompts).toHaveLength(1);
      expect(tx.db.prepare("SELECT COUNT(*) AS count FROM usage_records WHERE source = 'chat'").get()).toEqual({ count: 1 });
    });
  });

  it.each([
    ['库存报表导出', '导出报表那件事现在进展如何？', 'running'],
    ['配送地址校验', '配送地址校验目前卡在哪里？', 'running'],
    ['发票归档规则', '昨天发票归档的交付可以给我看看吗？', 'completed'],
    ['搬家物品清单', '已验收的搬家物品清单的最新结果是什么？', 'completed'],
  ] as const)('reads natural questions about %s without starting work', async (title, text, status) => {
    await withRouterFixture(async ({ tasks, send, model }) => {
      const target = putTask(tasks, 'task-query', status, title, 'run-current');
      model({ action: 'continue_task', taskId: target.id, instruction: text, confidence: 0.95 });
      const response = await send({ text });
      const result = await response.json();
      expect(result).toMatchObject({ task: { id: target.id }, continued: false, routerTrace: { stage: 1, finalAction: 'task_readback' } });
      expect(tasks.getTask(target.id)?.activeRunId).toBe('run-current');
      expect(tasks.listRunsByTask(target.id)).toHaveLength(0);
    });
  });

  it.each([
    '给我看看最新交付，然后补一条失败回归。',
    '先补上接口回归然后看一下这件事进度',
    '帮我把文件写完再告诉我这件事目前卡在哪里',
    '给我看一下最新交付并补一条接口测试',
    '完成',
  ])('preserves a mixed request for work and a result (%s)', async (text) => {
    await withRouterFixture(async ({ tasks, send, model }) => {
      const target = putTask(tasks, 'task-live', 'running', '检查索引', 'run-current');
      model({ action: 'continue_task', taskId: target.id, instruction: text, confidence: 0.95 });
      const result = await (await send({ text })).json();
      expect(result).toMatchObject({ task: { id: target.id }, continued: true, followUpMode: 'append' });
    });
  });

  it.each([
    ['running', false, '能给我看一下目前的进度吗？', '执行中'],
    ['running', false, '当前进度怎么样了？', '执行中'],
    ['completed', true, '给我看看最新交付。', '校验结果'],
    ['completed', true, '能给我看一下最新的交付结果吗？', '校验结果'],
    ['completed', true, '能否把上一轮交付结果发给我？', '校验结果'],
  ] as const)('reads an explicit %s target without executing (%s, %s)', async (status, accepted, text, replyText) => {
    await withRouterFixture(async ({ tasks, send, prompts, tx }) => {
      const target = putTask(tasks, 'task-explicit-readback', 'queued', '校验导出流程', 'run-readback');
      tasks.writeAheadQueuedRun(target, 'run-readback');
      expect(tasks.claimQueuedRun(target.id, 'run-readback')).toBe(true);
      if (status === 'completed') {
        expect(tasks.completeActiveRun(target.id, 'run-readback', '校验结果', new Date().toISOString())).toBe(true);
      }
      if (accepted) tx.db.prepare('UPDATE tasks SET merged_at = ? WHERE id = ?').run(new Date().toISOString(), target.id);
      const request = { text, taskId: target.id, expectedRunId: 'run-stale', clientMessageId: 'readback-request' };
      const response = await send(request);
      expect(response.status).toBe(200);
      const receipt = await response.json();
      expect(receipt).toMatchObject({
        task: { id: target.id }, continued: false, reply: expect.stringContaining(replyText),
        routerTrace: { stage: 0, finalAction: 'task_readback' },
      });
      expect(await (await send(request)).json()).toEqual(receipt);
      expect(tasks.listTasks()).toHaveLength(1);
      expect(tasks.getTask(target.id)).toMatchObject({ status, activeRunId: target.activeRunId });
      expect(tasks.listRunsByTask(target.id)).toHaveLength(1);
      expect(tasks.listPendingFollowUps(target.id, true)).toEqual([]);
      expect(prompts).toHaveLength(0);
    });
  });

  it('classifies a consecutive follow-up against the first committed route', async () => {
    await withRouterFixture(async ({ send, model, prompts, tasks }) => {
      const firstModel = Promise.withResolvers<object>();
      const firstDecision = { action: 'create_task', projectId: null, title: '报表 CSV', goal: '下载 CSV 报表',
        upstreamTaskIds: [], confidence: 0.95 };
      const queued = vi.spyOn(PureRouterService.prototype, 'enqueueV3');
      model(async () => firstModel.promise);
      model((prompt: string) => {
        const context = JSON.parse(prompt.split('\n').at(-1)!);
        const firstTask = context.tasks.find(({ title }: { title: string }) => title === '报表 CSV');
        return { action: 'continue_task', taskId: firstTask?.id ?? 'task-missing', instruction: '补导出空文件测试',
          confidence: firstTask ? 0.95 : 0.5 };
      });
      try {
        const first = send({ text: '做一个能下载的 CSV 报表。' });
        await vi.waitFor(() => expect(prompts).toHaveLength(1));
        const second = send({ text: '刚才那项顺手补个导出空文件测试。' });
        await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2));
        firstModel.resolve(firstDecision);
        const [created, followUp] = await Promise.all([first, second].map(async (result) => (await result).json()));
        expect(followUp).toMatchObject({ task: { id: created.task.id }, continued: true, followUpMode: 'append' });
        expect(tasks.listTasks(20)).toHaveLength(1);
        expect(tasks.listRunsByTask(created.task.id)).toHaveLength(1);
      } finally {
        firstModel.resolve(firstDecision);
        queued.mockRestore();
      }
    });
  });

  it.each([false, true])('requires a binding for generic high-confidence follow-ups (already addressed: %s)', async (addressed) => {
    await withRouterFixture(async ({ send, model, tasks }) => {
      const first = putTask(tasks, 'task-stock', 'running', '库存校验', 'run-stock');
      putTask(tasks, 'task-shipping', 'running', '配送校验', 'run-shipping');
      if (addressed) {
        const anchored = await send({ taskId: first.id, text: '库存这项接着做' });
        expect(anchored.status).toBe(200);
      }
      const text = '先别改接口，只补测试。';
      model({ action: 'continue_task', taskId: first.id, instruction: text, confidence: 0.97 });
      const result = await (await send({ text, clientMessageId: 'generic-followup' })).json();
      if (addressed) {
        expect(result).toMatchObject({ task: { id: first.id }, followUpMode: 'append' });
      } else {
        expect(result).toMatchObject({ route: 'chat', task: null, clarificationId: expect.any(String),
          routerTrace: { decision: { confidence: 0.97 }, finalAction: 'needs_confirmation', overriddenBy: 'unresolved_followup' } });
      }
    });
  });

  it.each(['model-association', 'project-only'])('confirms generic follow-ups after %s with two candidates', async (context) => {
    await withRouterFixture(async ({ send, model, tasks, projects }) => {
      const at = new Date().toISOString();
      const project = ProjectSchema.parse({
        id: 'project-stock', name: '库存台账', defaultExecutor: 'mock', createdAt: at, updatedAt: at,
      });
      projects.upsert(project);
      const first = putTask(tasks, 'task-stock', 'running', '盘点校验', 'run-stock', project.id);
      putTask(tasks, 'task-ship', 'running', '配送校验', 'run-ship', project.id);
      const decision = { action: 'continue_task', taskId: first.id, instruction: '继续处理', confidence: 0.97 };
      if (context === 'model-association') {
        model(decision);
        const previous = await (await send({ text: '顺手把盘点输入的空值补齐' })).json();
        expect(previous.routerTrace.stage).toBe(1);
        expect(previous.task.id).toBe(first.id);
      }
      model(decision);
      const text = context === 'project-only' ? '@库存台账 先别改接口，补测试。' : '先别改接口，补测试。';
      const result = await (await send({ text })).json();
      expect(result).toMatchObject({ route: 'chat', task: null, clarificationId: expect.any(String),
        routerTrace: { decision: { confidence: 0.97 }, overriddenBy: 'unresolved_followup' } });
    });
  });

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
      const command = await send({ text: '/tasks', taskId: target.id, mode: 'chat' });
      expect(await command.json()).toMatchObject({ routerTrace: { stage: 0, decision: { command: 'list_tasks' } } });
      const stale = await send({ text: '先补测试', taskId: target.id, expectedRunId: 'run-retired' });
      expect(stale.status).toBe(409);
      expect(tasks.getTask(target.id)?.activeRunId).toBe('run-current');
      expect(tasks.listPendingFollowUps(target.id)).toHaveLength(0);
      expect(prompts).toHaveLength(0);
    });
  });

  it('handles Telegram commands even when the reply points to an active Worker clarification', async () => {
    await withRouterFixture(async ({ tasks, projects, ops, tx, config, telegram, telegramReplies, prompts }) => {
      const runId = 'run-worker-clarifying';
      const task = putTask(tasks, 'task-worker-clarifying', 'queued', '核对配送规则', runId);
      const alwaysOn = new AlwaysOnRepository(tx);
      tasks.writeAheadQueuedRun(task, runId);
      expect(tasks.claimQueuedRun(task.id, runId)).toBe(true);
      parkWorkerClarification({ tasks, projects, ops, alwaysOn, sse: new SseHub(), artifactsDir: config.artifactsDir },
        task.id, runId, { question: '配送费用如何取整？', reason: '需要明确规则' }, () => undefined);
      const notice = alwaysOn.listPendingOutbox().find(item => item.timelineEventId === workerQuestionKey(runId))!;
      alwaysOn.linkWorkerClarificationNotice(notice.id, 'tg:42:55');

      for (const [index, text, command] of [
        [11, '/tasks', 'list_tasks'], [12, '/waiting', 'list_waiting'],
        [13, '/cancel ' + task.id, 'cancel_task'],
      ] as const) {
        await telegram({ id: index, text, replyTo: 55 });
        const ref = tasks.findTimelineEventByExternalMessage('telegram', `tg:42:${index}`);
        expect(tasks.getTimelineEventById(ref!.id)?.metadata).toMatchObject({ routerTrace: { stage: 0, decision: { command } } });
        expect(tasks.getTask(task.id)?.status).toBe(command === 'cancel_task' ? 'cancelled' : 'clarifying');
      }
      await telegram({ id: 13, text: '/cancel ' + task.id, replyTo: 55 });
      expect(telegramReplies).toHaveLength(3);
      expect(tasks.listRunsByTask(task.id).map(({ id, status }) => ({ id, status }))).toEqual([{ id: runId, status: 'cancelled' }]);
      expect(prompts).toHaveLength(0);
    }, true);
  });

  it('keeps scheduled task status and controls inside the bound Telegram account', async () => {
    await withRouterFixture(async ({ tasks, ops, telegram, telegramReplies, send, model, prompts }) => {
      const newToken = randomUUID();
      const settings = new SettingsService(ops, {});
      settings.updateTelegram({ enabled: true, botToken: newToken, allowedUserId: '42' });
      const owner = telegramAccount(newToken, 42);
      const previous = putTask(tasks, 'task-previous-owner', 'waiting_continue', '旧账号待继续说明', 'run-previous');
      const desktop = putTask(tasks, 'task-desktop-only', 'running', '仅电脑可见的复查', 'run-desktop');
      const own = putTask(tasks, 'task-current-owner', 'running', '当前账号的事项', 'run-current-owner');
      bindTelegramTaskAccount(ops, previous.id, telegramAccount(randomUUID(), 42));
      bindTelegramTaskAccount(ops, desktop.id, 'desktop-only');
      bindTelegramTaskAccount(ops, own.id, owner);
      await telegram({ id: 201, text: '/tasks', account: owner });
      expect(telegramReplies.at(-1)).toContain(own.title);
      expect(telegramReplies.at(-1)).not.toContain(previous.title);
      expect(telegramReplies.at(-1)).not.toContain(desktop.title);
      await telegram({ id: 202, text: '/waiting', account: owner });
      expect(telegramReplies.at(-1)).not.toContain(previous.title);
      await telegram({ id: 203, text: '/cancel ' + desktop.id, account: owner });
      expect(telegramReplies.at(-1)).toContain('找不到任务');
      expect(tasks.getTask(desktop.id)?.status).toBe('running');
      model({ action: 'chat', confidence: 0.99 });
      await telegram({ id: 204, text: '今天的普通问题', account: owner });
      expect(prompts.join(' ')).not.toContain(desktop.title);
      expect(prompts.join(' ')).not.toContain(previous.title);
      const local = await send({ text: '/tasks' });
      expect(await local.json()).toMatchObject({ reply: expect.stringContaining(desktop.title) });
    });
  });

  it('keeps plain continuation behind the approval and only proposes a new direction when instructed', async () => {
    await withRouterFixture(async ({ tasks, ops, config, send, prompts }) => {
      const runId = 'run-approval';
      const task = putTask(tasks, 'task-approval', 'queued', '核对配送规则', runId);
      tasks.writeAheadQueuedRun(task, runId);
      expect(tasks.claimQueuedRun(task.id, runId)).toBe(true);
      recordWorkerApproval({ tasks, ops, sse: new SseHub(), artifactsDir: config.artifactsDir }, task, runId,
        { type: 'approval_needed', approvalId: 'appr-pending', actionKind: 'system_change', summary: '变更配送规则', payloadPreview: '{}' }, []);
      for (const text of ['继续执行。', '请按原方案继续', 'Please proceed as planned.', '接着执行。', '请继续做。', '按计划继续。',
        '好的，继续执行。', '可以继续了。', '请按之前的方案继续。', '继续这个任务。', '同意。']) {
        const response = await send({ text, taskId: task.id, expectedRunId: runId });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: 'route_target_paused' });
      }
      expect(tasks.listTimelineEvents(100, task.id)).toEqual([]);
      const response = await send({ text: '先不改配送规则，补边界测试', taskId: task.id, expectedRunId: runId });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ approvalRedirectId: expect.any(String), continued: false, routerTrace: { stage: 0 } });
      expect(tasks.getTask(task.id)).toMatchObject({ activeRunId: runId, status: 'waiting_approval' });
      expect(ops.listPendingApprovals()).toHaveLength(1);
      expect(prompts).toHaveLength(0);
    });
  });

  it('guards Telegram card replies with the shown Run and reports what happened to the instruction', async () => {
    await withRouterFixture(async ({ tasks, tx, telegram, telegramReplies, prompts }) => {
      const task = putTask(tasks, 'task-run-cards', 'queued', '梳理配送规则', 'run-old');
      const alwaysOn = new AlwaysOnRepository(tx);
      for (const runId of ['run-old', 'run-current']) {
        tasks.writeAheadQueuedRun(task, runId);
        expect(tasks.claimQueuedRun(task.id, runId)).toBe(true);
        if (runId === 'run-old') {
          expect(tasks.completeActiveRun(task.id, runId, '已有交付', new Date().toISOString())).toBe(true);
        }
      }
      const oldNotice = alwaysOn.enqueueOutbox({ targetChannel: 'telegram', priority: 'normal', kind: 'delivery_card',
        taskId: task.id, runId: 'run-old', timelineEventId: null, dedupeKey: 'fixture-delivery', summaryText: '已有交付', payload: {} });
      expect(alwaysOn.markOutboxSent(oldNotice.id, 'tg:42:55')).toBe(true);
      await telegram({ id: 21, text: '先补测试', replyTo: 55 });
      expect(telegramReplies[0]).toContain('已切换执行轮次');
      expect(tasks.listPendingFollowUps(task.id)).toHaveLength(0);

      await telegram({ id: 22, text: '做到哪了？', replyTo: 55 });
      expect(telegramReplies[1]).toContain('执行中');
      expect(tasks.listPendingFollowUps(task.id)).toHaveLength(0);
      expect(alwaysOn.findTaskReplyByExternalMessage('tg:42:102')).toEqual({ taskId: task.id, runId: 'run-current' });

      await telegram({ id: 23, text: '先补测试', replyTo: 102 });
      expect(telegramReplies[2]).toContain('指令已排队');
      expect(tasks.listPendingFollowUps(task.id)).toMatchObject([
        { content: '先补测试', metadata: { followUpMode: 'append', queuedForAfterRunId: 'run-current', routerTrace: { stage: 0 } } },
      ]);

      const oldApproval = alwaysOn.enqueueOutbox({ targetChannel: 'telegram', priority: 'normal', kind: 'approval_request',
        taskId: task.id, runId: 'run-old', timelineEventId: null, dedupeKey: 'apr:closed', summaryText: '旧审批', payload: {} });
      expect(alwaysOn.markOutboxSent(oldApproval.id, 'tg:42:56')).toBe(true);
      await telegram({ id: 24, text: '做到哪了？', replyTo: 56 });
      expect(telegramReplies[3]).toContain('执行中');
      await telegram({ id: 25, text: '再加一个测试', replyTo: 56 });
      expect(telegramReplies[4]).toContain('已切换执行轮次');
      await telegram({ id: 26, text: '批准', replyTo: 56 });
      expect(telegramReplies[5]).toContain('这项审批已经处理');
      expect(tasks.listPendingFollowUps(task.id)).toHaveLength(1);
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
        originEventId: receipt.originEventId, status: 'pending', intent: 'steer', account: 'web', readbackScope: 'current',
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

  it('replays one queued message and attachment after the client loses a committed response', async () => {
    await withRouterFixture(async ({ tasks, send }) => {
      const target = putTask(tasks, 'task-with-lost-response', 'queued', '核对配送规则', 'run-original');
      tasks.writeAheadQueuedRun(target, 'run-original');
      const { attachment } = await (await send({
        filename: '检查结果.txt', base64: Buffer.from('local fixture').toString('base64'),
      }, '/v1/uploads')).json();
      const input = { text: '补一条回归测试', taskId: target.id, expectedRunId: 'run-original',
        deliveryIntent: 'append', attachments: [{ id: attachment.id }], clientMessageId: 'lost-desktop-ack' };
      const committed = Promise.withResolvers<{ originEventId: string }>();
      const proxy = createServer(async (req, res) => {
        try {
          const received = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
          const response = await send(received);
          expect(response.status).toBe(200);
          committed.resolve(await response.json());
        } catch (error) {
          committed.reject(error);
        } finally {
          res.destroy();
        }
      });
      try {
        const address = await listen(proxy);
        await expect(fetch(address, { method: 'POST', body: JSON.stringify(input),
          signal: AbortSignal.timeout(5_000) })).rejects.toThrow();
        const receipt = await committed.promise;
        expect(await (await send(input)).json()).toEqual(receipt);
        expect(tasks.listPendingFollowUps(target.id)).toHaveLength(1);
        expect(tasks.listTasks()).toHaveLength(1);
        expect(tasks.listRunsByTask(target.id)).toHaveLength(1);
        expect(tasks.listTimelineEvents(10, target.id).filter((event) => event.kind === 'user_message')).toEqual([
          expect.objectContaining({ id: receipt.originEventId, metadata: expect.objectContaining({
            clientMessageId: input.clientMessageId, attachments: [expect.objectContaining({ id: attachment.id })],
          }) }),
        ]);
      } finally {
        proxy.close();
      }
    });
  });

  it('commits one new task and a recoverable queued Run on concurrent replays', async () => {
    await withRouterFixture(async ({ tasks, send, model, config }) => {
      const decision = { action: 'create_task', projectId: null, title: '安排快递', goal: '安排今天寄件', confidence: 0.95 };
      model(decision);
      model(decision);
      const input = { text: '安排今天寄件', sourceChannel: 'telegram', telegramChatId: '42', externalMessageId: 'tg:42:10001' };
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
      await recoverRoutedRun(config, tasks, { startRun, cancel: vi.fn() }, run);
      expect(startRun).toHaveBeenCalledWith(target, run.id, undefined, [], 'human', { durableQueue: true });
    });
  });

  it('consumes a clarification once, and binds the original upload and text to its queued Run', async () => {
    await withRouterFixture(async ({ tasks, send, model, prompts, config }) => {
      const uploadResponse = await send({ filename: '样例.txt', base64: Buffer.from('attachment fixture').toString('base64') }, '/v1/uploads');
      const { attachment } = await uploadResponse.json();
      model({ action: 'chat', confidence: 0.6 });
      const prompt = await (await send({ text: '先看看这个文件', attachments: [attachment], clientMessageId: 'ambiguous-file' })).json();
      const path = `/v1/messages/clarifications/${prompt.clarificationId}/resolve`;
      const first = { clientMessageId: 'reply-a', choice: { action: 'create_task' } };
      const [a, b] = await Promise.all([send(first, path), send(first, path)]);
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      const receipt = await a.json();
      expect(await b.json()).toEqual(receipt);
      expect((await send({ ...first, clientMessageId: 'reply-b' }, path)).status).toBe(409);
      expect(tasks.listTasks()).toHaveLength(1);
      const origin = tasks.getTimelineEventById(prompt.originEventId);
      expect(origin?.metadata.clientMessageId).toBe('ambiguous-file');
      expect(origin).toMatchObject({ taskId: receipt.task.id, runId: receipt.task.activeRunId, content: expect.stringContaining('先看看这个文件'),
        metadata: { attachments: [expect.objectContaining({ id: attachment.id })] } });
      expect(tasks.getTimelineEventById(prompt.clarificationId)?.metadata.routingClarification).toMatchObject({ status: 'consumed', taskId: receipt.task.id });
      const run = tasks.getRun(receipt.task.activeRunId)!;
      const startRun = vi.fn();
      await recoverRoutedRun(config, tasks, { startRun, cancel: vi.fn() }, run);
      expect(startRun.mock.calls[0]?.[3]).toEqual([expect.objectContaining({ id: attachment.id })]);
      expect(prompts).toHaveLength(1);
    });
  });

  it('keeps rejected selections pending and deduplicates a continuation into the original target', async () => {
    await withRouterFixture(async ({ tasks, send, model, prompts }) => {
      const paused = putTask(tasks, 'task-paused', 'waiting_approval', '待审批任务', 'run-approval');
      const target = putTask(tasks, 'task-track', 'queued', '排队任务', 'run-track');
      model({ action: 'continue_task', taskId: target.id, instruction: '补一个反例', confidence: 0.61 });
      const prompt = await (await send({ text: '把失败路径也补上', clientMessageId: 'ambiguous-continue' })).json();
      const path = `/v1/messages/clarifications/${prompt.clarificationId}/resolve`;
      const select = (task: Task, runId: string) => ({ clientMessageId: `choose-${task.id}`, choice: { action: 'continue_task', taskId: task.id, expectedRunId: runId } });
      expect((await send(select(paused, 'run-approval'), path)).status).toBe(409);
      expect((await send(select(target, 'run-retired'), path)).status).toBe(409);
      expect(tasks.getTimelineEventById(prompt.clarificationId)?.metadata.routingClarification).toMatchObject({ status: 'pending' });
      const chosen = select(target, 'run-track');
      const first = await send(chosen, path);
      const output = await first.json();
      expect(output).toMatchObject({ task: { id: target.id }, continued: true, followUpMode: 'append' });
      expect(await (await send(chosen, path)).json()).toEqual(output);
      expect(tasks.listPendingFollowUps(target.id)).toEqual([expect.objectContaining({
        id: prompt.originEventId, metadata: expect.objectContaining({ followUpInstruction: '把失败路径也补上', queuedForAfterRunId: 'run-track' }),
      })]);
      expect(tasks.listPendingFollowUps(paused.id)).toHaveLength(0);
      expect(prompts).toHaveLength(1);
    });
  });

  it('reports an interrupted live dispatch as unknown on restart and does not requeue it', async () => {
    await withRouterFixture(async ({ tasks, send, model, tx, ops }) => {
      const target = putTask(tasks, 'task-recover-steer', 'queued', '测试断链', 'run-original');
      model({ action: 'continue_task', taskId: target.id, instruction: '保留同一轮', confidence: 0.6 });
      const prompt = await (await send({ text: '保留同一轮' })).json();
      const path = `/v1/messages/clarifications/${prompt.clarificationId}/resolve`;
      const answer = { clientMessageId: 'lost-ack', choice: { action: 'continue_task', taskId: target.id } };
      const receipt = await (await send(answer, path)).json();
      const currentPrompt = tasks.getTimelineEventById(prompt.clarificationId)!;
      tasks.updateTimelineEventMetadata(receipt.originEventId, { v3SteerStatus: 'dispatching', followUpMode: 'steer' });
      tasks.updateTimelineEventMetadata(prompt.clarificationId, { routingClarification: {
        ...(currentPrompt.metadata.routingClarification as object), disposition: '正在投递',
      } });
      const request = routingClarificationKey('web', answer.clientMessageId, { clarificationId: prompt.clarificationId, choice: answer.choice });
      refreshRoutingReceipt({ tx, tasks, ops, sse: new SseHub() }, request, {
        statusCode: 200, body: { ...receipt, followUpMode: 'steer', queued: undefined, deliveryState: 'dispatching' },
      });
      recoverRoutedSteers(tx, tasks);
      expect(await (await send(answer, path)).json()).toMatchObject({ originEventId: receipt.originEventId, deliveryState: 'unknown' });
      expect(tasks.listPendingFollowUps(target.id, true)).toEqual([]);
      expect(tasks.getTimelineEventById(prompt.clarificationId)?.metadata.routingClarification).toMatchObject({
        status: 'consumed', disposition: expect.stringContaining('未能确认插话是否送达'),
      });
    });
  });

  it('binds a Telegram reply to its original card and rejects an untrusted source claim', async () => {
    await withRouterFixture(async ({ tasks, send, model, prompts, telegram, telegramReplies }) => {
      model({ action: 'chat', confidence: 0.6 });
      await telegram({ id: 1, text: '顺便加一个复核' });
      const prompt = tasks.findTimelineEventByExternalMessage('telegram', 'tg:42:101');
      expect(prompt?.kind).toBe('assistant_reply');
      const path = `/v1/messages/clarifications/${prompt!.id}/resolve`;
      const claim = { clientMessageId: 'spoof', sourceChannel: 'telegram', telegramChatId: '42', choice: { action: 'create_task' } };
      expect((await send(claim, path, false)).status).toBe(403);
      expect((await send({ ...claim, telegramChatId: '43' }, path)).status).toBe(404);
      await telegram({ id: 2, replyTo: 101, text: '新建' });
      await telegram({ id: 2, replyTo: 101, text: '新建' });
      expect(telegramReplies).toHaveLength(2);
      expect(tasks.listTasks()).toEqual([expect.objectContaining({ intent: '顺便加一个复核' })]);
      expect(tasks.getTimelineEventById(prompt!.id)?.metadata.routingClarification).toMatchObject({ status: 'consumed' });
      await telegram({ id: 3, replyTo: 102, text: '再补失败路径' });
      expect(prompts).toHaveLength(1);
      expect(tasks.listTasks()).toHaveLength(1);
      const [task] = tasks.listTasks();
      expect(tasks.listPendingFollowUps(task!.id)).toMatchObject([{ content: '再补失败路径' }]);
    });
  });

  it('returns a Telegram rejection for a paused selection and handles the next message', async () => {
    await withRouterFixture(async ({ tasks, model, prompts, telegram, telegramReplies }) => {
      const paused = putTask(tasks, 'task-paused', 'waiting_approval', '需先审批', 'run-approval');
      model({ action: 'continue_task', taskId: paused.id, instruction: '再检查一下', confidence: 0.6 });
      await telegram({ id: 1, text: '再检查一下？' });
      const opener = tasks.findTimelineEventByExternalMessage('telegram', 'tg:42:101');
      await telegram({ id: 2, replyTo: 101, text: `继续 #${paused.id}` });
      expect(telegramReplies[1]).toContain('先处理这件事项的审批');
      expect(tasks.getTimelineEventById(opener!.id)?.metadata.routingClarification).toMatchObject({ status: 'pending' });
      model({ action: 'create_task', projectId: null, title: '寄件', goal: '安排寄件', confidence: 0.98 });
      await telegram({ id: 3, text: '安排寄件' });
      expect(prompts).toHaveLength(2);
      expect(telegramReplies[2]).toContain('寄件');
      expect(tasks.listTasks()).toHaveLength(2);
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

  it('clarifies a reference to existing same-name tasks even when the model tries to create one', async () => {
    await withRouterFixture(async ({ tasks, send, model, tx }) => {
      const title = '配送核对';
      const first = putTask(tasks, 'task-first-name', 'running', title, 'run-first');
      const second = putTask(tasks, 'task-second-name', 'running', title, 'run-second');
      const proposed = { action: 'create_task', projectId: null, title, goal: '补配送边界回归', confidence: 0.98 };
      const update = tx.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?');
      for (const [latest, earlier] of [[first, second], [second, first]] as const) {
        update.run('2026-01-02T00:00:00.000Z', latest.id);
        update.run('2026-01-01T00:00:00.000Z', earlier.id);
        model(proposed);
        const text = '配送核对这件事继续补配送边界回归。';
        const response = await send({ text, clientMessageId: latest.id });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ task: null, clarificationId: expect.any(String),
          routerTrace: { stage: 1, overriddenBy: 'task_target_ambiguous' } });
        expect(tasks.listTasks()).toHaveLength(2);
        expect(tasks.listPendingFollowUps(latest.id)).toEqual([]);
      }
      model(proposed);
      const create = await send({ text: '新建一个和配送核对这件事同名的事项。' });
      expect(create.status).toBe(201);
      expect(tasks.listTasks()).toHaveLength(3);
    });
  });

  it('carries read-only intent through a conflicting model or explicit target and its clarification', async () => {
    await withRouterFixture(async ({ tasks, send, model, prompts }) => {
      const named = putTask(tasks, 'task-named-readback', 'running', '库存报表导出', 'run-named');
      const other = putTask(tasks, 'task-other-readback', 'running', '配送核对', 'run-other');
      const text = '库存报表导出现在做到哪了？';
      model({ action: 'continue_task', taskId: other.id, instruction: text, confidence: 0.98 });
      for (const [stage, binding] of [[1, {}], [0, { taskId: other.id, expectedRunId: other.activeRunId }]] as const) {
        const response = await send({ text, ...binding, clientMessageId: `conflicting-readback-${stage}` });
        expect(response.status).toBe(200);
        const receipt = await response.json();
        expect(receipt).toMatchObject({ task: null, clarificationId: expect.any(String),
          routerTrace: { stage, finalAction: 'needs_confirmation', overriddenBy: 'readback_target_conflict' } });
        expect(tasks.getTimelineEventById(receipt.clarificationId)?.metadata.routingClarification).toMatchObject({ readbackScope: 'current' });
        const path = `/v1/messages/clarifications/${receipt.clarificationId}/resolve`;
        const create = await send({ clientMessageId: `new-readback-${stage}`, choice: { action: 'create_task' } }, path);
        expect(create.status).toBe(409);
        expect(await create.json()).toMatchObject({ error: 'readback_target_required' });
        const chosen = stage === 1 ? named : other;
        const choice = { clientMessageId: `chosen-readback-${stage}`,
          choice: { action: 'continue_task', taskId: chosen.id, expectedRunId: chosen.activeRunId } };
        const result = await (await send(choice, path)).json();
        expect(result).toMatchObject({ task: { id: chosen.id }, continued: false, reply: expect.stringContaining('执行中'),
          routerTrace: { finalAction: 'task_readback' } });
        expect(await (await send(choice, path)).json()).toEqual(result);
      }
      expect(prompts).toHaveLength(1);
      expect(tasks.listTasks()).toHaveLength(2);
      expect(tasks.listPendingFollowUps(named.id)).toEqual([]);
      expect(tasks.listPendingFollowUps(other.id)).toEqual([]);
    });
  });

  it('prompts Telegram to select an existing task for a read-only clarification', async () => {
    await withRouterFixture(async ({ tasks, telegram, telegramReplies, model }) => {
      const target = putTask(tasks, 'task-telegram-readback', 'running', '配送核对', 'run-current');
      model({ action: 'create_task', projectId: null, title: '无效计划', goal: '查看进展', confidence: 0.98 });
      await telegram({ id: 1, text: '能给我看一下目前的进度吗？' });
      expect(telegramReplies[0]).toContain('查询 #事项ID');
      expect(telegramReplies[0]).not.toContain('新建');
      await telegram({ id: 2, text: '新建', replyTo: 101 });
      expect(telegramReplies[1]).toContain('查询 #事项ID');
      await telegram({ id: 3, text: `查询 #${target.id}`, replyTo: 101 });
      expect(telegramReplies[2]).toContain('「配送核对」执行中。');
      expect(tasks.listTasks()).toHaveLength(1);
      expect(tasks.listPendingFollowUps(target.id)).toEqual([]);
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

  it('binds a uniquely matched projectHint on create_task even when the router model returns projectId: null', async () => {
    await withRouterFixture(async ({ projects, send, model }) => {
      const at = new Date().toISOString();
      const pegasProj = ProjectSchema.parse({
        id: 'proj-pegas', name: 'pegas', defaultExecutor: 'mock',
        workspacePaths: [{ path: '/tmp/pegas', alias: 'main', isPrimary: true }], createdAt: at, updatedAt: at,
      });
      projects.upsert(pegasProj);
      model({ action: 'create_task', projectId: null, title: '检查 Telegram 故障', goal: '检查代码', confidence: 0.96 });
      const res = await send({ text: 'pegas 的 telegram 无法发送测试消息，帮我查一下代码', clientMessageId: 'hint-bind-1' });
      expect(res.status).toBe(201);
      const body = await res.json() as { task: Task };
      expect(body.task.projectId).toBe(pegasProj.id);

      // Clarification -> create_task also inherits the uniquely matched project when choice.projectId is omitted
      model({ action: 'create_task', projectId: null, title: '低置信', goal: '检查代码', confidence: 0.4 });
      const clarified = await (await send({ text: 'pegas 的日志在哪里看', clientMessageId: 'hint-clarify-1' })).json() as { clarificationId: string };
      expect(clarified.clarificationId).toBeTruthy();
      const ans = await send({
        clientMessageId: 'hint-clarify-ans-1',
        choice: { action: 'create_task' },
      }, `/v1/messages/clarifications/${clarified.clarificationId}/resolve`);
      expect(ans.status).toBe(201);
      const ansBody = await ans.json() as { task: Task };
      expect(ansBody.task.projectId).toBe(pegasProj.id);
    });
  });
});
