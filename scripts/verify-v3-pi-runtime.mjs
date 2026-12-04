import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const binary = process.env.PEGAS_V3_PI_BIN || 'pi';
const model = 'pegas-ex02-runtime-fixture';
const text = '报告起点\u2028段内行分隔\u2029段落分隔\n' + '逐项校验记录：完整交付。\n'.repeat(2400) + '报告末尾。';
const billed = { prompt_tokens: 110, completion_tokens: 12_300, total_tokens: 12_410,
  prompt_tokens_details: { cached_tokens: 23, cache_write_tokens: 7 }, cost: 0.01234, is_byok: false };
const unpriced = { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 };
const token = randomUUID();
const pending = new Map();
const requests = new Map();
let gatewayFailure;

assert.notEqual(process.platform, 'win32', 'This probe verifies POSIX process groups.');
assert.equal(execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim(), '1.7.0');
assert.ok(Buffer.byteLength(text) > 50 * 1024);
const home = await mkdtemp(join(tmpdir(), 'pq-ex02-'));
let backend;
let backendExit;
let gateway;
let db;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function close(server) {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
}

async function waitFor(label, check, timeout = 10_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (gatewayFailure) throw gatewayFailure;
    assert.ok(!backend || backend.exitCode === null, 'The Pegas process exited while waiting for ' + label);
    const result = await check();
    if (result) return result;
    await delay(25);
  }
  assert.fail('Timed out waiting for ' + label);
}

function groupExists(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

function sendChunk(response, fields) {
  const chunk = { id: 'runtime-fixture', object: 'chat.completion.chunk', created: 1, model, ...fields };
  response.write('data: ' + JSON.stringify(chunk) + '\n\n');
}

async function finishStream(marker, content, usage) {
  const response = pending.get(marker);
  assert.ok(response && !response.destroyed, 'The surviving Pi HTTP request is still alive.');
  const packet = Buffer.from('data: ' + JSON.stringify({
    id: 'runtime-fixture', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  }) + '\n\n');
  const separators = ['\u2028', '\u2029'].map((character) => packet.indexOf(Buffer.from(character)) + 1).filter((offset) => offset > 0);
  let start = 0;
  for (const offset of separators) {
    response.write(packet.subarray(start, offset));
    await delay(8);
    start = offset;
  }
  response.write(packet.subarray(start));
  sendChunk(response, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  sendChunk(response, { choices: [], usage });
  response.end('data: [DONE]\n\n');
}

try {
  const launcher = join(home, 'pi-probe.cjs');
  await writeFile(launcher, [
    '#!' + process.execPath,
    "const { spawn } = require('node:child_process');",
    `const cli = spawn(${JSON.stringify(binary)}, process.argv.slice(2), { stdio: 'inherit' });`,
    "cli.once('error', () => process.exit(1));",
    "cli.once('exit', (code) => process.exit(code ?? 1));",
  ].join('\n') + '\n', { mode: 0o700 });
  gateway = createServer((request, response) => {
    void (async () => {
      assert.equal(request.url, '/openrouter.ai/v1/chat/completions');
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'));
      assert.equal(body.model, model);
      assert.equal(body.stream, true);
      const marker = /EX02_[A-D]/.exec(JSON.stringify(body.messages))?.[0];
      assert.ok(marker, 'The request belongs to an isolated test Run.');
      requests.set(marker, (requests.get(marker) ?? 0) + 1);
      pending.set(marker, response);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      sendChunk(response, { choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
    })().catch((error) => {
      gatewayFailure = error;
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  const gatewayPort = await listen(gateway);
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  backend = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { PATH: process.env.PATH, PEGAS_HOME: home, PEGAS_API_TOKEN: token, PEGAS_PORT: String(port),
      PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: launcher, PEGAS_MAX_WORKERS: '1', PEGAS_LLM_MODEL: model,
      PEGAS_LLM_BASE_URL: 'http://127.0.0.1:' + gatewayPort + '/openrouter.ai/v1' },
  });
  backendExit = once(backend, 'exit');
  const api = async (route, body) => {
    const response = await fetch('http://127.0.0.1:' + port + route, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(7_000),
    });
    const result = await response.json();
    assert.ok(response.ok, 'Unexpected HTTP ' + response.status + ' on ' + route + ': ' + JSON.stringify(result));
    return result;
  };
  await waitFor('Pegas health', () => api('/healthz').then((value) => value.executorHealthy).catch(() => false));
  db = new DatabaseSync(join(home, 'pegas.sqlite'), { readOnly: true });
  const runRow = db.prepare('SELECT status, pgid, summary FROM runs WHERE id = ?');

  const submit = async (marker) => {
    const { task } = await api('/v1/messages', { mode: 'task', text: marker + ' 隔离运行验收', clientMessageId: randomUUID() });
    assert.ok(task?.activeRunId);
    return task;
  };
  const started = async (marker, task) => {
    const run = await waitFor(marker + ' Pi request', () => requests.has(marker) && runRow.get(task.activeRunId));
    assert.equal(run.status, 'running');
    assert.ok(Number.isSafeInteger(run.pgid) && run.pgid > 1 && run.pgid !== backend.pid && run.pgid !== process.pid && groupExists(run.pgid));
    return { taskId: task.id, runId: task.activeRunId, pgid: run.pgid };
  };
  const slots = () => api('/v1/ops/slots').then((value) => value.slots);
  const activeCount = async () => {
    const state = await slots();
    return state.activeRegular + state.activeHumanEmergency;
  };
  const queued = async (marker) => {
    const task = await submit(marker);
    await waitFor('waiting for both occupied slots', async () => (await slots()).queuedHuman === 1);
    assert.equal(runRow.get(task.activeRunId).status, 'queued');
    assert.equal(requests.has(marker), false);
    return task;
  };
  const elapsedToGone = async (run, started) => {
    await waitFor('stopped process group', () => !groupExists(run.pgid), 2_000);
    const elapsed = Math.round(performance.now() - started);
    assert.ok(elapsed < 2_000, 'Process group did not stop within two seconds.');
    return elapsed;
  };

  const a = await started('EX02_A', await submit('EX02_A'));
  const b = await started('EX02_B', await submit('EX02_B'));
  assert.notEqual(a.pgid, b.pgid);
  assert.equal(await activeCount(), 2);
  const queuedC = await queued('EX02_C');
  const cancellationStarted = performance.now();
  const cancelled = await api('/v1/messages', { text: '/cancel ' + a.taskId, clientMessageId: randomUUID() });
  assert.match(cancelled.reply, /已停止任务/u);
  const cancelledMs = await elapsedToGone(a, cancellationStarted);
  assert.equal(runRow.get(a.runId).status, 'cancelled');
  assert.equal(runRow.get(b.runId).pgid, b.pgid);
  assert.ok(groupExists(b.pgid));

  const c = await started('EX02_C', queuedC);
  assert.equal(await activeCount(), 2);
  assert.notEqual(c.pgid, b.pgid);
  const queuedD = await queued('EX02_D');
  const crashAt = performance.now();
  // Crash the fixture's group leader. Pegas must reap the real Pi child.
  process.kill(c.pgid, 'SIGKILL');
  const crashedMs = await elapsedToGone(c, crashAt);
  await waitFor('crash failure persisted', () => runRow.get(c.runId)?.status === 'failed');
  assert.equal(runRow.get(b.runId).pgid, b.pgid);
  assert.ok(groupExists(b.pgid));
  assert.equal((await api('/healthz')).ok, true);

  const d = await started('EX02_D', queuedD);
  assert.equal(await activeCount(), 2);
  await finishStream('EX02_B', text, billed);
  await finishStream('EX02_D', '无供应商报价的独立交付。', unpriced);
  await waitFor('both surviving Runs delivered', () => [b, d].every((item) => runRow.get(item.runId)?.status === 'succeeded'));
  await waitFor('all slots are free', async () => (await activeCount()) === 0);
  assert.equal(runRow.get(b.runId).summary, text);
  const delivery = db.prepare("SELECT content, metadata_json FROM timeline_events WHERE run_id = ? AND kind = 'delivery_card'");
  const [event, ...extra] = delivery.all(b.runId);
  assert.equal(extra.length, 0);
  assert.equal(event.content, text);
  for (const { runId } of [a, c]) assert.equal(delivery.all(runId).length, 0);
  assert.equal(delivery.all(d.runId).length, 1);
  assert.deepEqual([...requests.values()], [1, 1, 1, 1]);
  assert.ok([a, b, c, d].every(({ pgid }) => !groupExists(pgid)));
  const detail = await api('/v1/tasks/' + b.taskId);
  assert.equal(detail.runs.find(({ id }) => id === b.runId)?.summary, text);
  assert.equal(detail.events.find(({ id }) => id === 'delivery:' + b.runId)?.content, text);

  const usage = db.prepare(`SELECT task_id AS task, executor_id AS executor, model, input_tokens AS input, output_tokens AS output,
    cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite, estimated_cost_usd AS cost
    FROM usage_records WHERE source = 'executor' AND run_id = ?`);
  const entries = usage.all(b.runId).map((row) => ({ ...row }));
  assert.deepEqual(entries, [{ task: b.taskId, executor: 'pi', model, input: 110, output: 12300, cacheRead: 23, cacheWrite: 7, cost: 0.01234 }]);
  assert.deepEqual(usage.all(d.runId).map((row) => ({ ...row })),
    [{ task: d.taskId, executor: 'pi', model, input: 30, output: 12, cacheRead: 0, cacheWrite: 0, cost: null }]);
  assert.equal(usage.all(a.runId).length + usage.all(c.runId).length, 0);
  console.log(JSON.stringify({ bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'),
    cancelledMs, crashedMs, input: 110, output: 12300, cacheRead: 23, cacheWrite: 7, billedUsd: 0.01234, unpricedUsd: null }));
} finally {
  db?.close();
  if (backend && backendExit) {
    backend.kill('SIGTERM');
    const timer = setTimeout(() => backend.kill('SIGKILL'), 4_000);
    try { await backendExit; } finally { clearTimeout(timer); }
  }
  if (gateway) await close(gateway);
  await rm(home, { recursive: true, force: true });
}
