import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TimelineEventSchema } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { publishWorkerDelivery } from '../server/src/domain/conversation-delivery.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

it('publishes one full result per run to the original conversation through first execution and reopen', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-conversation-delivery-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'test-conversation-delivery' });
  const tx = new TransactionManager(config.dbPath);
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const alwaysOn = new AlwaysOnRepository(tx);
  const sse = new SseHub();
  const broadcast = vi.spyOn(sse, 'broadcast');
  const executors = new ExecutorRegistry();
  const results = ['## 首次正文\n\n' + '本轮完整分析。'.repeat(1600), '## 重跑正文\n\n按新要求给出的完整分析。'];
  const releaseFirst = Promise.withResolvers<void>();
  const firstFinished = Promise.withResolvers<void>();
  let execution = 0;
  executors.register({
    id: 'mock',
    async healthCheck() { return { ok: true }; },
    async startRun() {
      const index = execution++;
      return {
        pgid: null,
        async *events() {
          try {
            yield { type: 'completed', summary: results[index]! };
            if (index === 0) await releaseFirst.promise;
            yield { type: 'completed', summary: '重复或晚到的正文' };
          } finally {
            if (index === 0) firstFinished.resolve();
          }
        },
        async steer() {},
        async resolveApproval() {},
        async cancel() {},
      };
    },
  });
  const runManager = new RunManager({
    stores: { projects, tasks, ops, alwaysOn },
    runtime: { config, executors },
    control: { sse },
  });
  const { server } = createApiServer({ config, tx, projects, tasks, ops, executors, runManager, sse, alwaysOn });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const request = (path: string, body?: object) => fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const timeline = async () => TimelineEventSchema.array().parse((await (await request('/v1/timeline')).json()).events);
    const response = await request('/v1/messages', { mode: 'task', text: '完整分析 Router 的结论' });
    expect(response.status).toBe(201);
    const { task } = await response.json();
    const firstRunId: string = task.activeRunId;
    await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('completed'));
    const origin = (await timeline()).find((event) => event.kind === 'user_message');

    const reopenedResponse = await request(`/v1/tasks/${task.id}/reopen`, { instruction: '补充重跑结果' });
    expect(reopenedResponse.status).toBe(200);
    const { runId: secondRunId } = await reopenedResponse.json();
    await vi.waitFor(() => expect(tasks.getTask(task.id)).toMatchObject({ status: 'completed', activeRunId: secondRunId }));
    releaseFirst.resolve();
    await firstFinished.promise;
    await vi.waitFor(() => expect(runManager.activeCount()).toBe(0));

    const cards = (await timeline()).filter((event) => event.kind === 'delivery_card');
    expect(cards).toHaveLength(2);
    expect(origin?.taskId).toBe(task.id);
    for (const [index, runId] of [firstRunId, secondRunId].entries()) {
      const eventId = `delivery:${runId}`;
      expect(cards).toContainEqual(expect.objectContaining({
        id: eventId, taskId: task.id, runId, content: results[index], sourceChannel: 'web',
        metadata: expect.objectContaining({ originEventId: origin?.id }),
      }));
      const updates = broadcast.mock.calls.filter(([message]) => message.type === 'timeline_updated' && message.eventId === eventId);
      expect(updates).toHaveLength(1);
    }
    expect(tasks.listRunsByTask(task.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: firstRunId, status: 'succeeded', summary: results[0] }),
      expect.objectContaining({ id: secondRunId, status: 'succeeded', summary: results[1] }),
    ]));
    expect(alwaysOn.listPendingOutbox()).toMatchObject([
      { runId: firstRunId, timelineEventId: `delivery:${firstRunId}`, payload: { markdown: results[0] } },
      { runId: secondRunId, timelineEventId: `delivery:${secondRunId}`, payload: { markdown: results[1] } },
    ]);
  } finally {
    releaseFirst.resolve();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it('rolls back an interrupted publication and rejects an older still-running run', () => {
  const tx = new TransactionManager(':memory:');
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const broadcast = vi.spyOn(sse, 'broadcast');
  const alwaysOn = new AlwaysOnRepository(tx);
  const deps = { tasks, ops, sse, alwaysOn };
  const createdAt = new Date().toISOString();
  const taskId = 'task-incoming';
  const oldRun = 'run-old';
  const newRun = 'run-new';
  try {
    tasks.insertTask({
      id: taskId, projectId: null, title: '检查原会话', intent: '检查原会话', clarifiedGoal: null,
      workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard', executorId: 'dsh',
      status: 'running', mergedAt: null, reopenedCount: 1, upstreamTaskIds: [], activeRunId: newRun,
      createdAt, updatedAt: createdAt,
    });
    tasks.insertTimelineEvent({
      id: 'ev-telegram-origin', taskId, runId: null, sourceChannel: 'telegram', externalMessageId: 'tg:9',
      kind: 'user_message', content: '检查原会话', steerConsumedByRunId: null, metadata: { inboxId: 'in-old' }, createdAt,
    });
    for (const id of [oldRun, newRun]) {
      tasks.insertRun({
        id, taskId, executorId: 'dsh', executionMode: 'standard', status: 'running',
        pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: null, errorMessage: null,
        startedAt: createdAt, finishedAt: null, createdAt,
      });
    }

    tasks.insertTimelineEvent({
      id: 'ev-new-direction', taskId, runId: newRun, sourceChannel: 'web', externalMessageId: null,
      kind: 'user_message', content: '核对第二轮', steerConsumedByRunId: null, metadata: {}, createdAt,
    });
    const publish = (runId: string, markdown: string) => publishWorkerDelivery(deps, { taskId, runId, markdown });
    expect(publish(oldRun, '旧轮结果')).toBeNull();
    tx.db.exec(`
      CREATE TRIGGER reject_outbox BEFORE INSERT ON outbox_messages
      BEGIN SELECT RAISE(ABORT, 'interrupted outbox'); END;
    `);
    expect(() => publish(newRun, '这轮的完整结果')).toThrow('interrupted outbox');
    expect(broadcast).not.toHaveBeenCalled();
    expect(tasks.getTask(taskId)).toMatchObject({ status: 'running', activeRunId: newRun });
    expect(tasks.listRunsByTask(taskId).find((run) => run.id === newRun)).toMatchObject({ status: 'running', summary: null });
    expect(tasks.listTimelineEvents()).toHaveLength(2);
    expect(alwaysOn.listPendingOutbox()).toHaveLength(0);

    tx.db.exec('DROP TRIGGER reject_outbox');
    expect(publish(newRun, '这轮的完整结果')).toBeTruthy();
    expect(publish(newRun, '重复结果')).toBeNull();
    expect(publish(oldRun, '晚到的旧轮结果')).toBeNull();
    expect(tasks.getTask(taskId)).toMatchObject({ status: 'completed', activeRunId: newRun });
    expect(tasks.listTimelineEvents().filter((event) => event.kind === 'delivery_card')).toMatchObject([{
      id: `delivery:${newRun}`, runId: newRun, sourceChannel: 'telegram', content: '这轮的完整结果',
      metadata: { originEventId: 'ev-telegram-origin', replySource: { id: 'ev-new-direction', at: createdAt, text: '核对第二轮' } },
    }]);
    expect(alwaysOn.listPendingOutbox()).toMatchObject([{ runId: newRun, payload: { markdown: '这轮的完整结果' } }]);
    expect(broadcast).toHaveBeenCalledTimes(2);
  } finally {
    tx.close();
  }
});
