import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Task } from '@pegas/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { publishWorkerDelivery } from '../server/src/domain/conversation-delivery.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const taskId = 'task-acceptance-fixture';

async function withServer(run: (fixture: {
  tasks: TaskRepository;
  deliver: (runId: string, alreadyStarted?: boolean) => void;
  post: (path: string, body: unknown) => Promise<Response>;
  detail: () => Promise<unknown>;
}) => Promise<void>, holdSteer?: RunManager['steer']) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-delivery-review-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: 'local-delivery-fixture' });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const projects = new ProjectRepository(tx);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  const runManager = holdSteer ? new RunManager(config, projects, tasks, ops, executors, sse) : undefined;
  if (holdSteer && runManager) vi.spyOn(runManager, 'steer').mockImplementation(holdSteer);
  const { server } = createApiServer({ config, tx, projects, tasks, ops, executors, sse, runManager });
  const now = new Date().toISOString();
  const task: Task = {
    id: taskId, projectId: null, title: 'Review a fixture', intent: 'Review the local fixture', clarifiedGoal: null,
    workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard', executorId: 'pi',
    status: 'running', reopenedCount: 0, mergedAt: null, activeRunId: null, upstreamTaskIds: [], createdAt: now, updatedAt: now,
  };
  tasks.insertTask(task);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
  try {
    await run({
      tasks,
      deliver(runId, alreadyStarted) {
        if (!alreadyStarted) {
          tasks.writeAheadQueuedRun(task, runId);
          expect(tasks.claimQueuedRun(taskId, runId)).toBe(true);
        }
        expect(publishWorkerDelivery({ tasks, ops, sse }, { taskId, runId, markdown: `Delivered ${runId}.` })).toBeTruthy();
      },
      post: (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) }),
      detail: () => fetch(`${base}/v1/tasks/${taskId}`, { headers }).then((response) => response.json()),
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe('RT-07 candidate delivery acceptance', () => {
  it('accepts only the current successful delivery and keeps replay tied to that Run', async () => {
    await withServer(async ({ tasks, post, deliver, detail }) => {
      const path = `/v1/tasks/${taskId}`;
      deliver('run-old');
      expect(await detail()).toMatchObject({ acceptanceRunId: 'run-old' });
      deliver('run-current');
      const stale = await post(path + '/merge', { expectedRunId: 'run-old' });
      expect(stale.status).toBe(409);
      expect(tasks.getTask(taskId)?.mergedAt).toBeNull();
      expect((await post(path + '/merge', {})).status).toBe(400);
      const accepted = await post(path + '/merge', { expectedRunId: 'run-current' });
      expect(accepted.status).toBe(200);
      const timestamp = tasks.getTask(taskId)?.mergedAt;
      expect(timestamp).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await post(path + '/merge', { expectedRunId: 'run-current' })).status).toBe(200);
      expect(tasks.getTask(taskId)?.mergedAt).toBe(timestamp);
      expect((await post(path + '/reopen', { expectedRunId: 'run-current' })).status).toBe(409);
      const followUp = await post('/v1/messages', { mode: 'task', text: `#${taskId} make another change` });
      expect(followUp.status).toBe(201);
      const { task } = await followUp.json();
      expect(task.id).not.toBe(taskId);
      expect(task.upstreamTaskIds).toEqual([taskId]);
      expect(tasks.getTask(taskId)).toMatchObject({ activeRunId: 'run-current', status: 'completed', mergedAt: timestamp });
    });
  });

  it('keeps a direct steer discoverable and blocks acceptance after an unproven acknowledgment', async () => {
    const received = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<boolean>();
    await withServer(async ({ tasks, post, deliver }) => {
      const task = tasks.getTask(taskId)!;
      const runId = 'run-steer-fixture';
      tasks.writeAheadQueuedRun(task, runId);
      expect(tasks.claimQueuedRun(taskId, runId)).toBe(true);
      const path = `/v1/tasks/${taskId}`;
      const steering = post(path + '/steer', { mode: 'steer', instruction: 'Include an extra check', expectedRunId: runId });
      let eventId: string;
      try {
        await received.promise;
        deliver(runId, true);
        const blocked = await post(path + '/merge', { expectedRunId: runId });
        expect(blocked.status).toBe(409);
        expect(await blocked.json()).toMatchObject({ error: 'pending_followup' });
        expect(tasks.getTask(taskId)?.mergedAt).toBeNull();
      } finally {
        acknowledge.resolve(true);
        const receipt = await steering;
        expect(receipt.status).toBe(200);
        ({ eventId } = await receipt.json());
      }
      expect(tasks.listPendingFollowUps(taskId, true)).toEqual([]);
      expect((await post(path + '/merge', { expectedRunId: runId })).status).toBe(409);
      expect((await post(`${path}/followups/${eventId}`, { action: 'cancel' })).status).toBe(200);
      expect((await post(path + '/merge', { expectedRunId: runId })).status).toBe(200);
    }, async () => {
      received.resolve();
      return acknowledge.promise;
    });
  });

  it('keeps acceptance unavailable after failure, missing delivery or before queued follow-up is resolved', async () => {
    await withServer(async ({ tasks, post, deliver, detail }) => {
      const path = `/v1/tasks/${taskId}/merge`;
      const task = tasks.getTask(taskId)!;
      tasks.writeAheadQueuedRun(task, 'run-failed');
      expect(tasks.claimQueuedRun(taskId, 'run-failed')).toBe(true);
      tasks.finishRun('run-failed', 'failed', null, 'Fixture failed');
      tasks.updateTaskStatus(taskId, 'failed', 'run-failed');
      expect((await post(path, { expectedRunId: 'run-failed' })).status).toBe(409);
      tasks.writeAheadQueuedRun(task, 'run-without-card');
      expect(tasks.claimQueuedRun(taskId, 'run-without-card')).toBe(true);
      expect(tasks.completeActiveRun(taskId, 'run-without-card', 'No delivery event yet', new Date().toISOString())).toBe(true);
      expect(await detail()).toMatchObject({ acceptanceRunId: null });
      expect((await post(path, { expectedRunId: 'run-without-card' })).status).toBe(409);
      deliver('run-delivered');
      tasks.insertTimelineEvent({
        id: 'pending-fixture', taskId, runId: null, sourceChannel: 'web', externalMessageId: null,
        kind: 'user_message', content: 'One queued instruction', steerConsumedByRunId: null,
        metadata: { followUpMode: 'append', followUpStatus: 'queued' }, createdAt: new Date().toISOString(),
      });
      const pending = await post(path, { expectedRunId: 'run-delivered' });
      expect(pending.status).toBe(409);
      expect(tasks.getTask(taskId)?.mergedAt).toBeNull();
      tasks.updateTimelineEventMetadata('pending-fixture', { followUpStatus: 'cancelled' });
      expect((await post(path, { expectedRunId: 'run-delivered' })).status).toBe(200);
    });
  });
});
