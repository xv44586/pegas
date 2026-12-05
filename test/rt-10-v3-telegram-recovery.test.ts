import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { TelegramUpdate } from '../server/src/channels/telegram/bot.js';
import { loadConfig } from '../server/src/config.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const pi = process.env.PEGAS_TEST_REAL_PI;
const owner = 101;
const answerText = '甲选择 JSON，并保留原始字段。';
const requestA = '整理甲事项专用表格';
const requestB = '整理乙事项专用表格';
const questionA = '甲事项需要确认的输出格式';
const questionB = '乙事项需要确认的输出格式';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
}

async function wait<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 12_000;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined) return value;
    } catch (error) { last = error; }
    await delay(60);
  }
  throw last ?? new Error('Timed out waiting for ' + label);
}

it.skipIf(!pi)('resumes only the original real Worker from a Telegram notice whose acknowledgement was lost on restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pegas-rt10-live-'));
  const token = randomUUID();
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: token });
  const tx = new TransactionManager(config.dbPath);
  const ops = new OpsRepository(tx);
  const tasks = new TaskRepository(tx);
  const received: Array<{ messageId: number; text: string }> = [];
  const updates: TelegramUpdate[] = [];
  const workerFailures: unknown[] = [];
  let routerCalls = 0;
  let resumedPrompts = 0;
  let botOffset = 0;
  const gateway = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.endsWith('/getUpdates')) {
        botOffset = Number(url.searchParams.get('offset'));
        await delay(65);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: updates.filter(update => update.update_id >= botOffset) }));
        return;
      }
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
      if (url.pathname.endsWith('/sendMessage')) {
        expect(body.chat_id).toBe(owner);
        const message = { messageId: 100 + received.length, text: body.text as string };
        received.push(message);
        if (message.text.includes(questionA) && received.filter(row => row.text.includes(questionA)).length === 1) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: message.messageId } }));
        return;
      }
      expect(url.pathname).toBe('/v1/chat/completions');
      if (!body.stream) {
        routerCalls++;
        const decision = { action: 'create_task', confidence: 0.2, projectId: null, title: '归属不明确',
          goal: '等待目标确认', upstreamTaskIds: [] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'rt10-fixture', choices: [{ message: { content: JSON.stringify(decision) } }] }));
        return;
      }
      const prompt = JSON.stringify(body.messages);
      const resumedA = prompt.includes(answerText);
      const question = prompt.includes(requestB) ? questionB : questionA;
      if (resumedA) {
        expect(prompt).toContain(requestA);
        expect(prompt).not.toContain(questionB);
        resumedPrompts++;
      } else {
        expect(prompt).toMatch(/整理[甲乙]事项专用表格/u);
        expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain('pegas_ask_clarification');
      }
      const delta = resumedA ? { role: 'assistant', content: '原事项已按 JSON 要求完成。' }
        : { role: 'assistant', tool_calls: [{ index: 0, id: 'rt10-question', type: 'function', function: {
          name: 'pegas_ask_clarification', arguments: JSON.stringify({ question, reason: '需要确认输出格式。' }),
        } }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, finish_reason] of [[delta, null], [{}, resumedA ? 'stop' : 'tool_calls']]) {
        res.write('data: ' + JSON.stringify({ id: 'rt10-proof', object: 'chat.completion.chunk', created: 1,
          model: 'rt10-fixture', choices: [{ index: 0, delta: part, finish_reason }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } catch (error) {
      workerFailures.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  let child: ChildProcess | undefined;
  let exit: Promise<[number | null, NodeJS.Signals | null]> | undefined;
  let base = '';
  let log = '';
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const request = (path: string, body?: object) => fetch(base + path, {
    headers, signal: AbortSignal.timeout(2_000), ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  const boot = async (gatewayPort: number) => {
    const reserve = createServer();
    const port = await listen(reserve);
    await close(reserve);
    base = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, ['--import', 'tsx', resolve(process.env.PEGAS_TEST_SERVER_ENTRY ?? 'server/src/index.ts')], {
      env: { PATH: process.env.PATH, HOME: home, PEGAS_HOME: home, PEGAS_HOST: '127.0.0.1', PEGAS_PORT: String(port),
        PEGAS_API_TOKEN: token, PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: pi, PEGAS_MAX_WORKERS: '1',
        PEGAS_LLM_BASE_URL: 'http://127.0.0.1:' + gatewayPort + '/v1', PEGAS_LLM_MODEL: 'rt10-fixture', PEGAS_LLM_API_KEY: 'loopback-key' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    exit = once(child, 'exit');
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { log = (log + chunk).slice(-4000); });
    await wait('daemon readiness', async () => (await request('/healthz')).ok ? true : undefined);
  };
  const stop = async (signal: NodeJS.Signals) => {
    if (!child || !exit) return;
    child.kill(signal);
    const result = await Promise.race([exit, delay(5_000, null, { ref: false })]);
    if (!result) { child.kill('SIGKILL'); await exit; }
    child = undefined;
    exit = undefined;
    expect(result).toEqual(signal === 'SIGKILL' ? [null, 'SIGKILL'] : [0, null]);
  };
  const createTask = async (text: string) => {
    const response = await request('/v1/messages', { mode: 'task', text, clientMessageId: randomUUID() });
    expect(response.status).toBe(201);
    return (await response.json()).task as { id: string; activeRunId: string };
  };
  const detached = async (id: string) => wait('parked and stopped Pi', () => {
    const task = tasks.getTask(id);
    return task?.status === 'clarifying' && ops.getKv<{ stopped?: boolean }>(`run.workspace.${task.activeRunId}`)?.stopped ? task : undefined;
  });
  try {
    const gatewayPort = await listen(gateway);
    new SettingsService(ops, {}).updateTelegram({ enabled: true, allowedUserId: '0' + owner,
      botToken: 'fixture:' + randomUUID(), apiBaseUrl: 'http://127.0.0.1:' + gatewayPort,
      notifyApproval: true, notifyDelivery: false, notifyBriefing: false });
    await boot(gatewayPort);
    const b = await createTask(requestB);
    await detached(b.id);
    const noticeB = await wait('B Telegram notification', () => received.find(row => row.text.includes(questionB)));
    await wait('canonical owner ID in the successful notification binding', () => {
      const stored = tx.db.prepare(
        "SELECT external_message_id AS externalId FROM outbox_messages WHERE task_id = ? AND kind = 'clarification_question'",
      ).get(b.id);
      return typeof stored?.externalId === 'string' && stored.externalId.startsWith(`tg:${owner}:`)
        && stored.externalId.endsWith(':' + noticeB.messageId) ? true : undefined;
    });
    const route = await request('/v1/messages', { mode: 'auto', text: '请帮忙继续处理未指出的事项。', clientMessageId: randomUUID() });
    const { clarificationId } = await route.json() as { clarificationId: string };
    expect(clarificationId).toBeTruthy();
    const a = await createTask(requestA);
    await detached(a.id);
    const original = await wait('Telegram receives A notice before returning its acknowledgement', () => received.find(row => row.text.includes(questionA)));
    const findNotice = () => tx.db.prepare(
      "SELECT id, external_message_id AS externalId FROM outbox_messages WHERE task_id = ? AND kind = 'clarification_question'",
    ).get(a.id) as { id: string; externalId: string | null };
    expect(findNotice().externalId).toBeNull();
    await stop('SIGKILL');
    tx.db.prepare('UPDATE outbox_messages SET deliver_after = ? WHERE id = ?').run('2099-01-01T00:00:00.000Z', findNotice().id);
    await boot(gatewayPort);
    const reply: NonNullable<TelegramUpdate['message']> = {
      message_id: 300, from: { id: owner }, chat: { id: owner, type: 'private' }, text: answerText,
      reply_to_message: { message_id: original.messageId, from: { id: 102, is_bot: true }, chat: { id: owner }, text: original.text },
    };
    updates.push({ update_id: 20, message: reply });
    await wait('A resumes and completes', () => tasks.getTask(a.id)?.status === 'completed' ? true : undefined);
    updates.push({ update_id: 21, message: reply });
    await wait('Telegram acknowledges the replay cursor', () => botOffset >= 22 ? true : undefined);
    expect(tasks.listRunsByTask(a.id).filter(run => run.triggerKind === 'resume_child')).toHaveLength(1);
    expect(tasks.getTask(b.id)).toMatchObject({ status: 'clarifying', activeRunId: b.activeRunId });
    expect(tasks.getTimelineEventById(clarificationId)?.taskId).toBeNull();
    expect(tasks.listTasks(20).map(task => task.id).sort()).toEqual([a.id, b.id].sort());
    expect(routerCalls).toBe(1);
    expect(resumedPrompts).toBe(1);
    expect(received.filter(row => row.text.includes(questionA))).toHaveLength(1);
    expect(workerFailures).toEqual([]);
  } catch (error) {
    throw new Error(`Live RT-10 test failed. ${log}`, { cause: error });
  } finally {
    await stop('SIGTERM');
    tx.close();
    await close(gateway);
    await rm(home, { recursive: true, force: true });
  }
}, 45_000);
