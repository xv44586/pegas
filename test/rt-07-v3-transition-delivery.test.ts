import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@pegas/contracts';
import { expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import type { ExecutorEvent } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { runInputKey, type RunInput } from '../server/src/scheduler/approval-resume.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

interface DeliveryFixture {
  post: (path: string, body: object) => Promise<Response>;
  start: (text: string, attachmentId?: string) => Promise<Task & { activeRunId: string }>;
  upload: (filename: string) => Promise<string>;
  finish: (runId: string) => void;
  confirmStop: () => void;
  started: string[];
  stopping: string[];
  steer: ReturnType<typeof vi.fn>;
  ops: OpsRepository;
  tx: TransactionManager;
  tasks: TaskRepository;
  runManager: RunManager;
}

async function withDeliveryFixture(
  test: (fixture: DeliveryFixture) => Promise<void>,
  behavior: 'finish' | 'confirm_stop' | 'exhaust_budget' = 'finish',
) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-transition-delivery-'));
  const config = loadConfig({
    PEGAS_HOME: home, PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: randomUUID(), PEGAS_MAX_RUN_STEPS: '2',
  });
  const tx = new TransactionManager(config.dbPath);
  const ops = new OpsRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const projects = new ProjectRepository(tx);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  const started: string[] = [];
  const stopping: string[] = [];
  const steer = vi.fn(async () => undefined);
  const stopProof = Promise.withResolvers<void>();
  const outcomes = new Map<string, ReturnType<typeof Promise.withResolvers<'deliver' | 'cancel'>>>();
  executors.register({
    id: 'pi',
    async healthCheck() { return { ok: true }; },
    async startRun({ runId, budgetLimits }) {
      const outcome = Promise.withResolvers<'deliver' | 'cancel'>();
      outcomes.set(runId, outcome);
      started.push(runId);
      return {
        pgid: null,
        steer,
        async resolveApproval() {},
        async cancel() {
          stopping.push(runId);
          if (behavior === 'confirm_stop') await stopProof.promise;
          outcome.resolve('cancel');
        },
        async *events(): AsyncIterable<ExecutorEvent> {
          if (behavior === 'exhaust_budget') {
            for (let step = 0; step < budgetLimits.maxToolSteps; step++) {
              yield { type: 'tool_start', callId: String(step), toolName: 'read', argsPreview: 'synthetic file' };
              yield { type: 'tool_end', callId: String(step), ok: true, outputPreview: 'synthetic evidence' };
            }
          }
          if (await outcome.promise === 'deliver') yield { type: 'completed', summary: '已核对测试材料。' };
        },
      };
    },
  });
  const runManager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config, executors },
    control: { sse },
  });
  const { server } = createApiServer({ config, tx, ops, tasks, projects, executors, sse, runManager });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const post = (path: string, body: object) => fetch(base + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(4_000),
    });
    await test({
      post, started, stopping, steer, ops, tx, tasks, runManager,
      confirmStop: () => stopProof.resolve(),
      finish: (runId) => outcomes.get(runId)!.resolve('deliver'),
      async start(text, attachmentId) {
        const created = await post('/v1/messages', {
          clientMessageId: randomUUID(), mode: 'task', text, ...(attachmentId ? { attachments: [{ id: attachmentId }] } : {}),
        });
        expect(created.status).toBe(201);
        const { task } = await created.json();
        return task;
      },
      async upload(filename) {
        const saved = await post('/v1/uploads', { filename, base64: Buffer.from('synthetic file contents').toString('base64') });
        expect(saved.status).toBe(201);
        const { attachment } = await saved.json();
        return attachment.id;
      },
    });
  } finally {
    stopProof.resolve();
    for (const outcome of outcomes.values()) outcome.resolve('cancel');
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await vi.waitFor(() => expect(runManager.getSlotStatus()).toMatchObject({
        activeRegular: 0, activeHumanEmergency: 0, queuedHuman: 0, queuedBackground: 0,
      }));
    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  }
}

it.each(['default', 'supersede'] as const)('dispatches a running V3 follow-up with an attachment in %s mode', async (mode) => {
  await withDeliveryFixture(async ({ post, upload, start, started, stopping, steer, tasks, ops, runManager, finish, confirmStop }) => {
    const originalAttachment = await upload('original.txt');
    const followUpAttachment = await upload('follow-up.txt');
    const task = await start('核对测试材料', originalAttachment);
    const oldRunId = task.activeRunId;
    await vi.waitFor(() => expect(runManager.hasActiveHandle(task.id)).toBe(true));
    const payload = {
      taskId: task.id, expectedRunId: oldRunId, clientMessageId: randomUUID(), text: '请核对刚上传的补充材料',
      attachments: [{ id: followUpAttachment }], ...(mode === 'supersede' ? { deliveryIntent: 'supersede' } : {}),
    };
    const response = await post('/v1/messages', payload);
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt).toMatchObject({
      task: { id: task.id }, continued: true, queued: true, followUpMode: mode === 'default' ? 'append' : 'supersede',
    });
    expect(await (await post('/v1/messages', payload)).json()).toEqual(receipt);
    expect(tasks.getTimelineEventById(receipt.originEventId)?.metadata.attachments).toMatchObject([{ id: followUpAttachment }]);
    expect(ops.getKv<RunInput>(runInputKey(oldRunId))?.attachments).toMatchObject([{ id: originalAttachment }]);
    if (mode === 'default') {
      expect(tasks.getTask(task.id)?.activeRunId).toBe(oldRunId);
      expect(tasks.listPendingFollowUps(task.id)).toMatchObject([{ id: receipt.originEventId }]);
      expect(stopping).toEqual([]);
      finish(oldRunId);
    } else {
      await vi.waitFor(() => expect(stopping).toEqual([oldRunId]));
      expect(started).toEqual([oldRunId]);
      expect(tasks.getRun(receipt.task.activeRunId)?.status).toBe('queued');
      confirmStop();
    }
    await vi.waitFor(() => expect(started).toHaveLength(2));
    const nextRunId = started[1]!;
    expect(tasks.getTask(task.id)?.activeRunId).toBe(nextRunId);
    expect(tasks.getRun(nextRunId)).toMatchObject({ taskId: task.id, parentRunId: oldRunId, triggerKind: 'rework_child' });
    expect(tasks.getRun(oldRunId)?.status).toBe(mode === 'default' ? 'succeeded' : 'superseded');
    expect(ops.getKv<RunInput>(runInputKey(nextRunId))?.attachments).toMatchObject([{ id: followUpAttachment }]);
    expect(tasks.listRunsByTask(task.id)).toHaveLength(2);
    expect(tasks.listPendingFollowUps(task.id)).toEqual([]);
    expect(steer).not.toHaveBeenCalled();
  }, mode === 'supersede' ? 'confirm_stop' : 'finish');
});

it('keeps normal V3 delivery behind the budget pause and uses its own decision endpoint', async () => {
  await withDeliveryFixture(async ({ post, start, started, tasks, ops }) => {
    const task = await start('核对材料直到工具预算暂停');
    const runId = task.activeRunId;
    const budgetId = 'budget:' + runId;
    await vi.waitFor(() => expect(tasks.getTask(task.id)).toMatchObject({ status: 'waiting_continue', activeRunId: runId }));
    const before = ops.getApproval(budgetId);
    expect(before).toMatchObject({ status: 'pending', runId, actionKind: 'budget_override' });
    const timeline = tasks.listTimelineEvents(30, task.id);
    for (const deliveryIntent of ['steer', 'append', 'supersede'] as const) {
      const request = await post('/v1/messages', {
        clientMessageId: randomUUID(), taskId: task.id, expectedRunId: runId, text: '再核对遗漏项', deliveryIntent,
      });
      expect(request.status).toBe(409);
      expect(await request.json()).toMatchObject({ error: 'route_target_paused', message: expect.stringContaining('预算暂停') });
    }
    expect(ops.getApproval(budgetId)).toEqual(before);
    expect(tasks.listTimelineEvents(30, task.id)).toEqual(timeline);
    expect(tasks.listRunsByTask(task.id)).toMatchObject([{ id: runId, status: 'waiting_approval' }]);
    const decision = await post('/v1/approvals/' + encodeURIComponent(budgetId) + '/budget', { action: 'accept_partial' });
    expect(decision.status).toBe(200);
    expect(await decision.json()).toEqual({ resumedRunId: null });
    expect(tasks.getTask(task.id)).toMatchObject({ status: 'completed', activeRunId: runId, mergedAt: null });
    expect(started).toEqual([runId]);
  }, 'exhaust_budget');
});

it('asks which V3 task to use and binds the original message only after confirmation', async () => {
  await withDeliveryFixture(async ({ post, start, upload, tx, tasks }) => {
    const first = await start('配送核对');
    const second = await start('配送核对');
    const attachmentId = await upload('confirmation.txt');
    const update = tx.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?');
    const conflicts: Array<{ originEventId: string; clarificationId: string }> = [];
    for (const [latest, earlier] of [[first, second], [second, first]] as const) {
      update.run('2026-01-02T00:00:00.000Z', latest.id);
      update.run('2026-01-01T00:00:00.000Z', earlier.id);
      const ambiguous = await post('/v1/messages', { text: '#配送核对 补一条测试', clientMessageId: randomUUID() });
      expect(ambiguous.status).toBe(200);
      expect(await ambiguous.json()).toMatchObject({ task: null, clarificationId: expect.any(String),
        routerTrace: { stage: 0, overriddenBy: 'task_target_ambiguous' } });
      const request = {
        taskId: latest.id, expectedRunId: latest.activeRunId, replyToTaskId: earlier.id,
        text: '补一条测试', clientMessageId: randomUUID(), attachments: [{ id: attachmentId }],
      };
      const conflict = await post('/v1/messages', request);
      expect(conflict.status).toBe(200);
      const receipt = await conflict.json();
      expect(receipt).toMatchObject({ task: null, clarificationId: expect.any(String),
        routerTrace: { stage: 0, overriddenBy: 'task_target_conflict' } });
      expect(await (await post('/v1/messages', request)).json()).toEqual(receipt);
      expect(tasks.getTimelineEventById(receipt.originEventId)).toMatchObject({ taskId: null,
        metadata: { attachments: [{ id: attachmentId }], clientMessageId: request.clientMessageId } });
      conflicts.push(receipt);
    }
    for (const task of [first, second]) {
      expect(tasks.getTask(task.id)?.activeRunId).toBe(task.activeRunId);
      expect(tasks.listRunsByTask(task.id)).toMatchObject([{ id: task.activeRunId }]);
      expect(tasks.listPendingFollowUps(task.id)).toEqual([]);
    }
    const [receipt] = conflicts;
    const clarification = `/v1/messages/clarifications/${receipt!.clarificationId}/resolve`;
    const answer = { clientMessageId: randomUUID(), choice: { action: 'continue_task', taskId: second.id, expectedRunId: second.activeRunId } };
    const resolution = await post(clarification, answer);
    expect(resolution.status).toBe(200);
    const resolved = await resolution.json();
    expect(resolved).toMatchObject({ task: { id: second.id, activeRunId: second.activeRunId }, queued: true,
      originEventId: receipt!.originEventId });
    expect(await (await post(clarification, answer)).json()).toEqual(resolved);
    expect(tasks.listPendingFollowUps(first.id)).toEqual([]);
    expect(tasks.listPendingFollowUps(second.id)).toMatchObject([{ id: receipt!.originEventId, metadata: { attachments: [{ id: attachmentId }] } }]);
  });
});
