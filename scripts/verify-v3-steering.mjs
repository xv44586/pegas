import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const instruction = 'Add the same fixture check to the reply.';
const model = 'local-steering-fixture';
const token = randomUUID();
const success = { opening: 'Verify two identical steering instructions.', requests: [], holds: Array.from({ length: 3 }, () => Promise.withResolvers()) };
const failures = [
  { name: 'empty stream', delta: null },
  { name: 'whitespace only', delta: { content: '  ' } },
  { name: 'thinking only', delta: { reasoning_content: 'No visible answer.' } },
].map((scenario) => ({ ...scenario, opening: 'Verify an incomplete model reply: ' + scenario.name,
  requests: [], holds: [Promise.withResolvers()] }));

async function handleGateway(req, res) {
  const bytes = Buffer.concat(await Array.fromAsync(req));
  const body = JSON.parse(bytes.toString('utf8'));
  assert.equal(body.stream, true);
  const scenario = failures.find(({ opening }) => JSON.stringify(body.messages).includes(opening)) ?? success;
  const step = scenario.requests.push(body.messages) - 1;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.flushHeaders();
  await scenario.holds[step]?.promise;
  const delta = scenario === success || step === 0 ? { content: 'Verified fixture output.' } : scenario.delta;
  if (delta) {
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } },
    ];
    for (const chunk of chunks) res.write('data: ' + JSON.stringify({
      id: ['response', String(step)].join('-'), object: 'chat.completion.chunk', created: 1, model, ...chunk,
    }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
}

const gateway = createServer((req, res) => {
  void handleGateway(req, res).catch((error) => {
    console.error(error);
    res.destroy();
    process.exitCode = 1;
  });
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function waitFor(description, check, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  assert.fail(description);
}

const home = await mkdtemp(join(tmpdir(), 'pegas-steering-probe-'));
const gatewayPort = await listen(gateway);
const allocator = createServer();
const port = await listen(allocator);
await new Promise((resolve) => allocator.close(resolve));
const worker = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
  cwd: new URL('../', import.meta.url), stdio: ['ignore', 'ignore', 'inherit'],
  env: { PATH: process.env.PATH, PEGAS_HOME: home, PEGAS_PORT: String(port), PEGAS_HOST: '127.0.0.1',
    PEGAS_API_TOKEN: token, PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: process.env.PEGAS_TEST_PI_BIN || 'pi',
    PEGAS_LLM_BASE_URL: `http://127.0.0.1:${gatewayPort}/v1`, PEGAS_LLM_MODEL: model },
});
const exited = once(worker, 'exit');

async function api(path, input, expected = 200) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { 'authorization': 'Bearer ' + token, 'content-type': 'application/json' },
    ...(input ? { method: 'POST', body: JSON.stringify(input) } : {}), signal: AbortSignal.timeout(2500),
  });
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

const detail = (taskId) => api(`/v1/tasks/${taskId}`);
const payload = (task, clientMessageId) => ({ taskId: task.id, expectedRunId: task.activeRunId, deliveryIntent: 'steer', text: instruction, clientMessageId });
const issue = (input) => api('/v1/messages', input);

function statusFor(detail, eventIds) {
  return eventIds.map((id) => detail.events.find((event) => event.id === id)?.metadata.v3SteerStatus);
}

try {
  await waitFor('Pegas startup', async () => {
    assert.equal(worker.exitCode, null);
    try { return await api('/healthz'); } catch { return false; }
  }, 16_000);
  const { task } = await api('/v1/messages', { mode: 'task', text: success.opening }, 201);
  await waitFor('first model request', () => success.requests.length === 1);
  const pid = (await detail(task.id)).runs[0].pgid;
  const firstInput = payload(task, 'duplicate-first');
  const first = await issue(firstInput);
  const second = await issue(payload(task, 'duplicate-second'));
  assert.equal(first.steerAccepted, true);
  assert.equal(second.steerAccepted, true);
  assert.notEqual(first.originEventId, second.originEventId);
  assert.equal((await issue(firstInput)).originEventId, first.originEventId);
  const ids = [first.originEventId, second.originEventId];
  assert.deepEqual(statusFor(await detail(task.id), ids), ['accepted', 'accepted']);
  success.holds[0].resolve();
  await waitFor('second model request', () => success.requests.length === 2);
  assert.deepEqual(statusFor(await detail(task.id), ids), ['requesting', 'accepted']);
  success.holds[1].resolve();
  await waitFor('third model request', () => success.requests.length === 3);
  success.holds[2].resolve();
  const completed = await waitFor('one successful original Run', async () => {
    const state = await detail(task.id);
    if (state.task.status === 'completed') return state;
  });
  assert.deepEqual(statusFor(completed, ids), ['applied', 'applied']);
  assert.equal(completed.runs.length, 1);
  assert.equal(completed.runs[0].pgid, pid);
  assert.equal(completed.runs[0].id, task.activeRunId);
  assert.equal((await issue(firstInput)).steerApplied, true);
  const occurrences = success.requests.map((messages) => messages.filter(({ role }) => role === 'user')
    .flatMap(({ content }) => Array.isArray(content) ? content.map((part) => part.text) : [content])
    .filter((text) => text === instruction).length);
  assert.deepEqual(occurrences, [0, 1, 2]);

  for (const failure of failures) {
    const { task: terminal } = await api('/v1/messages', { mode: 'task', text: failure.opening }, 201);
    await waitFor('first model request for ' + failure.name, () => failure.requests.length === 1);
    const invalid = payload(terminal, 'invalid-response-' + terminal.id);
    const received = await issue(invalid);
    assert.equal(received.steerAccepted, true);
    failure.holds[0].resolve();
    const failed = await waitFor('invalid reply leaves the Run failed and steering unknown', async () => {
      const state = await detail(terminal.id);
      return state.task.status === 'failed' && statusFor(state, [received.originEventId])[0] === 'unknown' ? state : null;
    }, 32_000);
    assert.equal(failed.runs.length, 1);
    const replay = await issue(invalid);
    assert.equal(replay.deliveryState, 'unknown');
    assert.equal(replay.steerAccepted, undefined);
    assert.equal(replay.steerApplied, undefined);
  }
  assert.doesNotMatch(JSON.stringify([...success.requests, ...failures.flatMap(({ requests }) => requests)]), /pegas-steer-v1/u);
  console.log('Real Pi steering verified. Two input events applied in the original process. Empty, whitespace and thinking-only replies stayed unconfirmed.');
} finally {
  for (const hold of [...success.holds, ...failures.flatMap(({ holds }) => holds)]) hold.resolve();
  worker.kill('SIGTERM');
  const killDeadline = setTimeout(() => worker.kill('SIGKILL'), 3000);
  await exited;
  clearTimeout(killDeadline);
  gateway.closeAllConnections();
  await new Promise((resolve) => gateway.close(resolve));
  await rm(home, { recursive: true, force: true });
}
