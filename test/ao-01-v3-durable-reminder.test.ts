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

const pi = process.env.PEGAS_TEST_REAL_PI;
const content = '复核仓库验收清单';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

async function wait<T>(probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 12_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) { lastError = error; }
    await delay(80);
  }
  throw lastError ?? new Error('The reminder state was not reached.');
}

it.skipIf(!pi)('confirms a V3 reminder, then delivers its exact text once after offline expiry', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pegas-durable-reminder-'));
  const token = randomUUID();
  const errors: unknown[] = [];
  const telegramSends: Array<{ chat_id: number; text: string }> = [];
  let requests = 0;
  let routerCalls = 0;
  let telegramPolls = 0;
  let gatewayPort: number;
  const model = 'reminder-fixture';
  const gateway = createServer(async (request, response) => {
    try {
      if (request.url?.split('?')[0]?.endsWith('/getUpdates')) {
        telegramPolls++;
        await delay(50);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, result: [] }));
        return;
      }
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      if (request.url?.endsWith('/sendMessage')) {
        telegramSends.push(body);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, result: { message_id: telegramSends.length } }));
        return;
      }
      expect(request.url).toBe('/v1/chat/completions');
      if (!body.stream) {
        routerCalls++;
        const classification = { action: 'create_task', confidence: 0.99, projectId: null, title: '复核提醒',
          goal: '八秒后提醒我' + content, upstreamTaskIds: [] };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ model, choices: [{ message: { content: JSON.stringify(classification) } }] }));
        return;
      }
      expect(body.stream).toBe(true);
      const first = ++requests % 2 === 1;
      if (first) expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain('pegas_schedule_followup');
      else {
        expect(JSON.stringify(body.messages)).toContain('提醒已保存');
        if (requests === 2) {
          const previousPolls = telegramPolls;
          await configureTelegram(gatewayPort, '102');
          await wait(async () => telegramPolls > previousPolls ? true : undefined);
        }
      }
      const delta = first
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'reminder-proof', type: 'function', function: {
          name: 'pegas_schedule_followup', arguments: JSON.stringify({ delaySeconds: 8, text: content, channel: requests === 1 ? 'telegram' : 'inbox' }),
        } }] } : { role: 'assistant', content: content + '提醒已保存，届时会出现在收件箱。' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (value: object, finish_reason: string | null) => response.write('data: ' + JSON.stringify({
        id: 'reminder-proof', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: value, finish_reason }],
      }) + '\n\n');
      frame(delta, null);
      frame({}, first ? 'tool_calls' : 'stop');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  let child: ChildProcess | null = null;
  let stopped: Promise<[number | null, NodeJS.Signals | null]> | null = null;
  let base = '';
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const request = (path: string, body?: object) => fetch(base + path, {
    headers, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(2_000),
  });
  const read = async (path: string) => {
    const result = await request(path);
    expect(result.status).toBe(200);
    return result.json();
  };
  const configureTelegram = async (gatewayPort: number, owner: string) => {
    const result = await fetch(base + '/v1/settings/telegram', {
      method: 'PUT', headers, body: JSON.stringify({ enabled: true, botToken: '123:fixture-token', allowedUserId: owner,
        apiBaseUrl: 'http://127.0.0.1:' + gatewayPort, notifyApproval: false, notifyDelivery: true }),
      signal: AbortSignal.timeout(2_000),
    });
    expect(result.status).toBe(200);
    await result.arrayBuffer();
  };
  const boot = async (gatewayPort: number) => {
    const reservation = createServer();
    const port = await listen(reservation);
    await close(reservation);
    base = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, ['--import', 'tsx', resolve(process.env.PEGAS_TEST_SERVER_ENTRY ?? 'server/src/index.ts')], {
      env: {
        PATH: process.env.PATH, HOME: home, PEGAS_HOME: home, PEGAS_HOST: '127.0.0.1', PEGAS_PORT: String(port), PEGAS_API_TOKEN: token,
        PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: pi, PEGAS_LLM_BASE_URL: 'http://127.0.0.1:' + gatewayPort + '/v1',
        PEGAS_LLM_MODEL: model, PEGAS_LLM_API_KEY: 'reminder-test-fixture',
      },
      stdio: 'ignore',
    });
    stopped = once(child, 'exit');
    await wait(() => read('/healthz'));
  };
  const stop = async () => {
    if (!child || !stopped) return;
    child.kill('SIGTERM');
    const status = await Promise.race([stopped, delay(6_000, null, { ref: false })]);
    if (!status) { child.kill('SIGKILL'); await stopped; }
    child = null;
    stopped = null;
    expect(status?.[0]).toBe(0);
  };
  try {
    gatewayPort = await listen(gateway);
    await boot(gatewayPort);
    await configureTelegram(gatewayPort, '101');
    await wait(async () => telegramPolls > 0 ? true : undefined);
    const created = await request('/v1/messages', { text: '八秒后提醒我' + content, mode: 'auto', clientMessageId: randomUUID() });
    expect(created.status).toBe(201);
    const { task } = await created.json();
    const approval = await wait(async () => {
      expect(errors).toEqual([]);
      return (await read('/v1/approvals')).approvals.find((item: { taskId: string }) => item.taskId === task.id);
    });
    expect(approval.payloadPreview).toContain(content);
    const { at } = JSON.parse(approval.payloadPreview) as { at: string };
    expect((await read('/v1/schedules')).schedules).toEqual([]);
    const path = '/v1/approvals/' + encodeURIComponent(approval.id) + '/resolve';
    expect((await request(path, { decision: 'approved', expectedPayloadDigest: 'a'.repeat(64) })).status).toBe(409);
    const responses = await Promise.all([1, 2].map(() => request(path, { decision: 'approved', expectedPayloadDigest: approval.payloadDigest })));
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const schedule = await wait(async () => {
      const { schedules } = await read('/v1/schedules');
      return schedules.find((item: { kind: string }) => item.kind === 'reminder_notification');
    });
    expect(schedule.nextRunAt).toBe(at);
    await wait(async () => {
      const detail = await read('/v1/tasks/' + task.id);
      return detail.task.status === 'completed' ? detail : undefined;
    });
    const receipt = await wait(async () => {
      const { items } = await read('/v1/inbox');
      return items.find((row: { kind: string; taskId: string; status: string }) =>
        row.kind === 'delivery_card' && row.taskId === task.id && row.status === 'sent');
    });
    expect(receipt).toMatchObject({ summaryText: expect.stringContaining(content), externalMessageId: expect.stringMatching(/^web-/) });
    expect(telegramSends).toEqual([]);
    expect(Date.now()).toBeLessThan(Date.parse(at));
    await stop();
    await delay(Math.max(0, Date.parse(at) - Date.now() + 100));
    const readReminder = async () => {
      const { items } = await read('/v1/inbox');
      return items.filter((item: { dedupeKey: string | null }) => item.dedupeKey === 'timer:' + schedule.id + ':' + at);
    };
    await boot(gatewayPort);
    const [item] = await wait(async () => {
      const items = await readReminder();
      return items.some((row: { status: string }) => row.status === 'sent') ? items : undefined;
    });
    expect(item).toMatchObject({ taskId: task.id, summaryText: content, targetChannel: 'all',
      externalMessageId: expect.stringMatching(/^web-/) });
    expect(telegramSends).toEqual([]);
    expect((await readReminder())).toHaveLength(1);
    await stop();
    await boot(gatewayPort);
    expect((await readReminder()).map((row: { id: string }) => row.id)).toEqual([item.id]);

    const another = await request('/v1/messages', { text: '再给我一个提醒', mode: 'task', clientMessageId: randomUUID() });
    expect(another.status).toBe(201);
    const { task: second } = await another.json();
    const nextApproval = await wait(async () => (await read('/v1/approvals')).approvals.find((row: { taskId: string }) => row.taskId === second.id));
    expect((await request('/v1/approvals/' + encodeURIComponent(nextApproval.id) + '/resolve', {
      decision: 'approved', expectedPayloadDigest: nextApproval.payloadDigest,
    })).status).toBe(200);
    await wait(async () => {
      const detail = await read('/v1/tasks/' + second.id);
      return detail.task.status === 'completed' ? detail : undefined;
    });
    const waiting = await request('/v1/messages', { text: '/waiting', clientMessageId: randomUUID() });
    expect((await waiting.json()).reply).toContain('/cancel ' + nextApproval.id);
    const cancel = await request('/v1/messages', { text: '/cancel ' + nextApproval.id, clientMessageId: randomUUID() });
    expect((await cancel.json()).reply).toBe('已取消提醒。');
    expect((await read('/v1/schedules')).schedules.find((row: { id: string }) => row.id === nextApproval.id).enabled).toBe(false);
    expect(telegramSends).toEqual([]);
    expect(routerCalls).toBe(1);
    expect(requests).toBe(4);
    expect(errors).toEqual([]);
  } finally {
    await stop();
    await close(gateway);
    await rm(home, { recursive: true, force: true });
  }
}, 45_000);
