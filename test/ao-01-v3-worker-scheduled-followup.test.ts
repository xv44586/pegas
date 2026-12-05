import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';

const pi = process.env.PEGAS_TEST_REAL_PI;
const tool = 'pegas_schedule_followup';
const prompt = '复查测试样例';
const model = 'scheduled-followup-fixture';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
}

it.skipIf(!pi)('starts the approved Worker follow-up exactly once after a cold restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pegas-worker-followup-'));
  const token = randomUUID();
  const failures: unknown[] = [];
  let initial = 0;
  let followed = 0;
  const gateway = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      expect(request.url).toBe('/v1/chat/completions');
      expect(body.stream).toBe(true);
      const userText = body.messages.filter((message: { role: string }) => message.role === 'user')
        .flatMap((message: { content: string | Array<{ text?: string }> }) =>
          typeof message.content === 'string' ? [message.content] : message.content.map(part => part.text ?? '')).join('\n');
      let delta: object;
      let stop = 'stop';
      if (userText.includes('后台跟进已保存')) {
        delta = { role: 'assistant', content: '后台跟进已安排。' };
      } else if (userText.includes('## User Task Input\n为这项工作安排')) {
        initial += 1;
        expect(body.tools.map((entry: { function: { name: string } }) => entry.function.name)).toContain(tool);
        delta = { role: 'assistant', tool_calls: [{
          index: 0, id: 'approved-followup', type: 'function',
          function: { name: tool, arguments: JSON.stringify({ prompt, delaySeconds: 12 }) },
        }] };
        stop = 'tool_calls';
      } else {
        expect(userText).toContain('## User Task Input\n' + prompt);
        followed += 1;
        delta = { role: 'assistant', content: '已完成复查。' };
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [value, finish] of [[delta, null], [{}, stop]]) {
        response.write('data: ' + JSON.stringify({
          id: 'scheduled-followup-fixture', object: 'chat.completion.chunk', created: 1, model,
          choices: [{ index: 0, delta: value, finish_reason: finish }],
        }) + '\n\n');
      }
      response.end('data: [DONE]\n\n');
    } catch (error) {
      failures.push(error);
      response.writeHead(500).end();
    }
  });
  const wait = <T,>(probe: () => Promise<T>) => vi.waitFor(probe, { interval: 80, timeout: 8_000 });
  let child: ChildProcess | undefined;
  let exited: Promise<[number | null, NodeJS.Signals | null]> | undefined;
  let base: string;
  let port: number;
  const request = (path: string, body?: object) => fetch(base + path, {
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(2_000),
  });
  const read = async (path: string) => {
    const response = await request(path);
    expect(response.status).toBe(200);
    return response.json();
  };
  const start = async () => {
    const reservation = createServer();
    const servicePort = await listen(reservation);
    await close(reservation);
    base = 'http://127.0.0.1:' + servicePort;
    child = spawn(process.execPath, ['--import', 'tsx', resolve(process.env.PEGAS_TEST_SERVER_ENTRY ?? 'server/src/index.ts')], {
      env: { PATH: process.env.PATH, HOME: home, PEGAS_HOME: home, PEGAS_HOST: '127.0.0.1', PEGAS_PORT: String(servicePort),
        PEGAS_API_TOKEN: token, PEGAS_V3_PI_BIN: pi, PEGAS_LLM_BASE_URL: 'http://127.0.0.1:' + port + '/v1',
        PEGAS_LLM_MODEL: model, PEGAS_LLM_API_KEY: token },
      stdio: 'ignore',
    });
    exited = once(child, 'exit');
    await wait(() => read('/healthz'));
  };
  const stop = async () => {
    if (!child || !exited) return;
    if (child.exitCode === null) child.kill('SIGTERM');
    const status = await Promise.race([exited, delay(6_000, null, { ref: false })]);
    if (!status) {
      child.kill('SIGKILL');
      await exited;
    }
    child = undefined;
    exited = undefined;
    expect(status?.[0]).toBe(0);
  };
  try {
    port = await listen(gateway);
    await start();
    const created = await request('/v1/messages', { text: '为这项工作安排后台跟进：' + prompt, mode: 'task' });
    expect(created.status).toBe(201);
    const { task } = await created.json();
    const approval = await wait(async () => {
      expect(failures).toEqual([]);
      const { approvals } = await read('/v1/approvals');
      const item = approvals.find((entry: { taskId: string }) => entry.taskId === task.id);
      expect(item).toBeDefined();
      return item;
    });
    expect(approval.summary).toBe('后台跟进待批准');
    const { at } = JSON.parse(approval.payloadPreview);
    expect(JSON.parse(approval.payloadPreview)).toMatchObject({ text: prompt, channel: 'task' });
    expect((await read('/v1/schedules')).schedules).toEqual([]);
    expect(followed).toBe(0);
    const path = '/v1/approvals/' + encodeURIComponent(approval.id) + '/resolve';
    expect((await request(path, { decision: 'approved', expectedPayloadDigest: 'a'.repeat(64) })).status).toBe(409);
    const raced = await Promise.all([1, 2].map(() => request(path, { decision: 'approved', expectedPayloadDigest: approval.payloadDigest })));
    expect(raced.map(result => result.status).sort()).toEqual([200, 409]);
    await wait(async () => expect((await read('/v1/tasks/' + task.id)).task.status).toBe('completed'));
    expect((await read('/v1/schedules')).schedules).toMatchObject([{ id: approval.id, kind: 'follow_up', nextRunAt: at }]);
    expect(Date.now()).toBeLessThan(Date.parse(at));
    expect(initial).toBe(1);
    expect(followed).toBe(0);
    await stop();
    await delay(Math.max(0, Date.parse(at) - Date.now() + 100));
    await start();
    const next = await wait(async () => {
      expect(failures).toEqual([]);
      const { tasks } = await read('/v1/tasks');
      const results = tasks.filter((row: { upstreamTaskIds: string[] }) => row.upstreamTaskIds.includes(task.id));
      expect(results).toMatchObject([{ clarifiedGoal: prompt, status: 'completed', executorId: 'pi' }]);
      return results[0].id;
    });
    await stop();
    await start();
    expect((await read('/v1/tasks')).tasks.filter((row: { id: string }) => row.id === next)).toHaveLength(1);
    expect(followed).toBe(1);
  } finally {
    try { await stop(); }
    finally {
      await close(gateway);
      await rm(home, { recursive: true, force: true });
    }
  }
}, 60_000);
