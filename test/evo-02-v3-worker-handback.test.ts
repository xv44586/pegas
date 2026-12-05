import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '@pegas/contracts';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { HttpError } from '../server/src/domain/errors.js';
import { recordWorkerHandback } from '../server/src/domain/handback-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { observeSteering, steerDigest } from '../server/src/domain/steering-evidence.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const now = () => new Date().toISOString();

function taskForRun(tasks: TaskRepository, tx: TransactionManager, id: string, runId: string) {
  const task: Task = {
    id, title: id, projectId: null, intent: 'Finish current work', clarifiedGoal: null,
    workerProfile: 'coding', executionMode: 'standard', executorId: 'pi', workspaceMode: { kind: 'none' },
    status: 'running', activeRunId: runId, reopenedCount: 0, mergedAt: null, upstreamTaskIds: [],
    createdAt: now(), updatedAt: now(),
  };
  if (!tasks.getTask(id)) tasks.insertTask(task);
  tasks.writeAheadQueuedRun(task, runId);
  tasks.updateTaskStatus(id, 'running', runId);
  tx.db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(runId);
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'pegas-handback-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const projects = new ProjectRepository(tx);
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const memories = new MemoryRepository(tx);
  const ledger = { tasks, projects, ops, sse };
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, memories, tasks,
    { onHandback: (input, scope) => recordWorkerHandback(ledger, input, scope) });
  taskForRun(tasks, tx, 'task-source', 'run-previous');
  taskForRun(tasks, tx, 'task-source', 'run-current');
  taskForRun(tasks, tx, 'task-other', 'run-other');

  const addSteer = (id: string, taskId: string, runId: string, applied: boolean, sourceChannel: 'web' | 'telegram' = 'web') => {
    const content = 'Please change the unrelated report.';
    const digest = steerDigest(content);
    tasks.insertTimelineEvent({
      id, taskId, runId: null, sourceChannel, kind: 'user_message', content, externalMessageId: null,
      steerConsumedByRunId: null, createdAt: now(),
      metadata: { followUpMode: 'steer', followUpStatus: 'steered', v3SteerStatus: 'accepted',
        v3SteerDigest: digest, queuedForAfterRunId: runId, attachments: [] },
    });
    if (applied) {
      const scope = { taskId, runId };
      observeSteering(ledger, scope, { phase: 'request', batch: 'batch-one', messages: [{ runId, eventId: id, digest }] });
      observeSteering(ledger, scope, { phase: 'response', batch: 'batch-one', eventIds: [id] });
    }
  };

  const reserve = vi.fn();
  const capability = (taskId: string | null, runId = 'run-current', requireLiveRun = true) =>
    (JSON.parse(readFileSync(bridge.issueCapability(runId, null, taskId, {
      requireLiveRun, workspaceTools: requireLiveRun ? { reserve, authorize: () => { throw new Error('No workspace files are granted.'); } } : undefined,
    }), 'utf8')) as { secret: string }).secret;
  const returnFollowup = (secret: string, body: object, path = '/bridge/handback') =>
    new Promise<{ status?: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = request({ socketPath: config.bridgeSocketPath, path, method: 'POST',
        headers: { 'x-pegas-cap': secret, 'content-type': 'application/json' } }, async (res) => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse((await Array.fromAsync(res)).join('')) });
        } catch (error) { reject(error); }
      });
      req.on('error', reject).end(JSON.stringify({ tool: 'pegas_ask_clarification', callId: randomUUID(), args: body }));
    });
  return { config, tx, tasks, projects, ops, sse, bridge, addSteer, capability, returnFollowup, reserve,
    async close() { await bridge.close(); tx.close(); rmSync(home, { recursive: true, force: true }); } };
}

describe('V3 Worker handback of a received follow-up', () => {
  it('publishes one main conversation receipt for the applied origin and preserves both tasks and the original message', async () => {
    const f = fixture();
    await f.bridge.start();
    try {
      const origin = 'ev-applied';
      f.addSteer(origin, 'task-source', 'run-current', true, 'telegram');
      const original = f.tasks.getTimelineEventById(origin);
      const before = f.tasks.listTasks();
      const broadcast = vi.spyOn(f.sse, 'broadcast');
      const secret = f.capability('task-source');
      const results = await Promise.all([f.returnFollowup(secret, { eventId: origin }), f.returnFollowup(secret, { eventId: origin })]);
      expect(results[0]).toEqual({ status: 200, body: { ok: true, data: { eventId: expect.any(String) } } });
      expect(results[1]).toEqual(results[0]);
      const receipt = f.tasks.getTimelineEventById((results[0]!.body.data as { eventId: string }).eventId);
      expect(receipt).toMatchObject({
        kind: 'assistant_reply', taskId: null, runId: null, sourceChannel: 'telegram', externalMessageId: null,
        metadata: { workerHandback: { taskId: 'task-source', runId: 'run-current', originEventId: origin } },
      });
      expect(receipt?.content).toContain('主对话重新发送');
      expect(f.tasks.getTimelineEventById(origin)).toEqual(original);
      expect(f.tasks.listTasks()).toEqual(before);
      expect(f.reserve).toHaveBeenCalledTimes(2);
      expect(f.tasks.listAuditByTask('task-source').filter(({ entryType }) => entryType === 'worker_handback')).toHaveLength(1);
      expect(broadcast.mock.calls).toEqual([[{ type: 'timeline_updated', eventId: receipt?.id, taskId: null }]]);
    } finally { await f.close(); }
  });

  it('rejects other or unconfirmed origins, stale and unscoped capabilities, and request-supplied instructions', async () => {
    const f = fixture();
    await f.bridge.start();
    try {
      f.addSteer('ev-fresh', 'task-source', 'run-current', true);
      f.addSteer('ev-accepted', 'task-source', 'run-current', false);
      f.addSteer('ev-previous', 'task-source', 'run-previous', true);
      f.addSteer('ev-other', 'task-other', 'run-other', true);
      const current = f.capability('task-source');
      const previous = f.capability('task-source', 'run-previous');
      const legacy = f.capability('task-source', 'run-legacy', false);
      const noTask = f.capability(null, 'run-unscoped', false);
      const before = f.tasks.listTimelineEvents();
      for (const eventId of ['ev-missing', 'ev-accepted', 'ev-previous', 'ev-other']) {
        expect(await f.returnFollowup(current, { eventId })).toMatchObject({ status: 200, body: { ok: false, error: 'handback_origin_unavailable' } });
      }
      expect(await f.returnFollowup(current, { eventId: 'ev-fresh', taskId: 'task-other', message: 'different request', sourceChannel: 'telegram' }))
        .toMatchObject({ status: 400 });
      expect(await f.returnFollowup(current, { eventId: 'ev-fresh', question: 'Different action?', reason: 'Fixture', attachments: [{ id: 'other' }] }))
        .toMatchObject({ status: 400 });
      expect(await f.returnFollowup(current, { eventId: 'ev-fresh' }, '/bridge/workspace')).toMatchObject({ status: 400 });
      expect(await f.returnFollowup(previous, { eventId: 'ev-previous' })).toMatchObject({ status: 409 });
      expect(await f.returnFollowup(legacy, { eventId: 'ev-fresh' })).toMatchObject({ status: 403 });
      expect(await f.returnFollowup(noTask, { eventId: 'ev-fresh' })).toMatchObject({ status: 403 });
      f.bridge.pauseForEmergencyStop();
      expect(await f.returnFollowup(current, { eventId: 'ev-fresh' })).toMatchObject({ status: 409, body: { error: 'execution_paused' } });
      f.bridge.resumeAfterEmergencyStop();
      f.reserve.mockImplementationOnce(() => { throw new HttpError(409, 'run_steps', 'Tool budget reached.'); });
      expect(await f.returnFollowup(current, { eventId: 'ev-fresh' })).toMatchObject({ status: 409, body: { error: 'run_steps' } });
      f.bridge.revokeCapability('run-current');
      expect(await f.returnFollowup(current, { eventId: 'ev-fresh' })).toMatchObject({ status: 401 });
      expect(f.tasks.listTimelineEvents()).toEqual(before);
    } finally { await f.close(); }
  });

  it('retires the public authenticated HTTP route without dispatching the supplied message', async () => {
    const f = fixture();
    const { server } = createApiServer({ ...f, executors: new ExecutorRegistry() });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const path = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/tasks/task-source/handback`;
      const reply = await fetch(path, {
        method: 'POST', headers: { authorization: `Bearer ${f.config.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Can we discuss the report in chat?', reason: 'Outside current task' }),
      });
      expect(reply.status).toBe(404);
      expect(await reply.json()).toEqual({ error: 'not_found', message: 'Endpoint not found.' });
      expect(f.tasks.listTimelineEvents()).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await f.close();
    }
  });

  it('rolls back the receipt if its audit cannot be saved and allows a later retry', async () => {
    const f = fixture();
    await f.bridge.start();
    try {
      f.addSteer('ev-retry', 'task-source', 'run-current', true);
      const secret = f.capability('task-source');
      const original = f.tasks.getTimelineEventById('ev-retry');
      const broadcast = vi.spyOn(f.sse, 'broadcast');
      vi.spyOn(f.ops, 'appendAudit').mockImplementationOnce(() => { throw new Error('Fixture audit failed.'); });
      expect(await f.returnFollowup(secret, { eventId: 'ev-retry' }))
        .toMatchObject({ status: 200, body: { ok: false, error: 'workspace_io_error' } });
      expect(f.tasks.getTimelineEventById('ev-handback-ev-retry')).toBeNull();
      expect(broadcast).not.toHaveBeenCalled();
      expect(await f.returnFollowup(secret, { eventId: 'ev-retry' }))
        .toMatchObject({ status: 200, body: { ok: true, data: { eventId: 'ev-handback-ev-retry' } } });
      expect(f.tasks.getTimelineEventById('ev-retry')).toEqual(original);
      expect(broadcast).toHaveBeenCalledTimes(1);
    } finally { await f.close(); }
  });
});

const pi = process.env.PEGAS_TEST_REAL_PI;
it.skipIf(!pi || process.platform === 'win32')('returns a live follow-up from a real Pi response through the production service and main conversation feed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-real-handback-'));
  const token = randomUUID();
  const releaseFirstAnswer = Promise.withResolvers<void>();
  const listen = async (server: Server) => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const close = (server: Server) => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
  let count = 0;
  let expectedOrigin = '';
  let handbackEventId = '';
  let diagnostics = '';
  const gatewayErrors: unknown[] = [];
  const gateway = createServer((req, res) => {
    void (async () => {
      expect(req.url).toBe('/v1/chat/completions');
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
      expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain('pegas_ask_clarification');
      const messages = JSON.stringify(body.messages);
      expect(messages).not.toContain('pegas-steer-v1');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      let delta: object = { content: 'Completed the original fixture work.' };
      let finish = 'stop';
      switch (++count) {
        case 1:
          await releaseFirstAnswer.promise;
          break;
        case 2: {
          expect(messages).toContain('The separate report belongs elsewhere.');
          expect(messages).toContain('Pegas follow-up reference: ' + expectedOrigin);
          delta = { tool_calls: [{ index: 0, id: 'call_return_fixture', type: 'function', function: {
            name: 'pegas_ask_clarification', arguments: JSON.stringify({ eventId: expectedOrigin }),
          } }] };
          finish = 'tool_calls';
          break;
        }
        case 3: {
          const result = body.messages.find((message: { role: string }) => message.role === 'tool');
          expect(result).toBeDefined();
          const text = typeof result.content === 'string' ? result.content : result.content[0].text;
          ({ eventId: handbackEventId } = JSON.parse(text));
          expect(handbackEventId).toBe('ev-handback-' + expectedOrigin);
          break;
        }
        default: throw new Error('Unexpected model request.');
      }
      for (const choice of [{ delta: { role: 'assistant' }, finish_reason: null }, { delta, finish_reason: null },
        { delta: {}, finish_reason: finish }]) {
        res.write(`data: ${JSON.stringify({ id: 'response-' + count, object: 'chat.completion.chunk',
          created: 1, model: body.model, choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    })().catch(error => { gatewayErrors.push(error); res.destroy(); });
  });
  const gatewayUrl = await listen(gateway);
  const reserve = createServer();
  const base = await listen(reserve);
  await close(reserve);
  const server = spawn(process.execPath, ['--import', 'tsx', resolve(process.env.PEGAS_TEST_SERVER_ENTRY ?? 'server/src/index.ts')], {
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PEGAS_HOME: home, PEGAS_HOST: '127.0.0.1', PEGAS_PORT: new URL(base).port,
      PEGAS_API_TOKEN: token, PEGAS_V3_PI_BIN: pi, PEGAS_LLM_BASE_URL: gatewayUrl + '/v1', PEGAS_LLM_MODEL: 'fixture', PEGAS_LLM_API_KEY: 'fixture' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(server, 'close');
  for (const stream of [server.stdout, server.stderr]) stream?.on('data', chunk => { diagnostics += String(chunk); });
  const api = async (path: string, body?: object, status = 200) => {
    const response = await fetch(base + path, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(2000),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const wait = (probe: () => void | Promise<void>) => vi.waitFor(probe, { timeout: 9000, interval: 50 });
  try {
    await wait(async () => {
      expect(server.exitCode, diagnostics).toBeNull();
      await api('/healthz');
    });
    const { task } = await api('/v1/messages', { mode: 'task', text: 'Complete the original fixture work.' }, 201);
    await wait(() => expect(count).toBe(1));
    const followup = await api('/v1/messages', { taskId: task.id, expectedRunId: task.activeRunId, deliveryIntent: 'steer',
      clientMessageId: 'manual-followup', text: 'The separate report belongs elsewhere.' });
    expect(followup.steerAccepted).toBe(true);
    expectedOrigin = followup.originEventId;
    releaseFirstAnswer.resolve();
    await wait(async () => {
      expect(gatewayErrors).toEqual([]);
      expect((await api('/v1/tasks/' + task.id)).task.status).toBe('completed');
    });
    const { events } = await api('/v1/timeline');
    expect(events.filter(({ id }: { id: string }) => id === handbackEventId)).toEqual([expect.objectContaining({
      kind: 'assistant_reply', taskId: null, runId: null, content: expect.stringContaining('主对话重新发送'),
      metadata: expect.objectContaining({ workerHandback: expect.objectContaining({ taskId: task.id, runId: task.activeRunId, originEventId: expectedOrigin }) }),
    })]);
    const detail = await api('/v1/tasks/' + task.id);
    expect(detail.runs).toHaveLength(1);
    expect((await api('/v1/tasks')).tasks).toHaveLength(1);
    expect(detail.events).toContainEqual(expect.objectContaining({ id: expectedOrigin, steerConsumedByRunId: task.activeRunId,
      metadata: expect.objectContaining({ v3SteerStatus: 'applied' }) }));
  } finally {
    releaseFirstAnswer.resolve();
    try {
      server.kill('SIGTERM');
      const outcome = await Promise.race([exited, delay(4000, null, { ref: false })]);
      if (!outcome) { server.kill('SIGKILL'); await exited; }
      expect(outcome?.[0], diagnostics).toBe(0);
    } finally {
      await close(gateway);
      rmSync(home, { recursive: true, force: true });
    }
  }
}, 25_000);
