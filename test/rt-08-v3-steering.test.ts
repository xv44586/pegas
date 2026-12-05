import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '@pegas/contracts';
import { canRetryStoredRun } from '../server/src/api/routes-message-followups.js';
import { projectRoutingReceipt, type Receipt } from '../server/src/api/routes-v3-clarification.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { saveUploadedAttachment } from '../server/src/api/upload-and-telegram.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { carryQueuedSteering, finishSteering, flagReplacedSteering, observeSteering, steerDigest } from '../server/src/domain/steering-evidence.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { runInputKey } from '../server/src/scheduler/approval-resume.js';
import { queueRoutedFollowUpRetry, recoverCompletedFollowUps, recoverRoutedRun, recoverRoutedSteers } from '../server/src/scheduler/routed-message-runs.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

function openFixture(home: string) {
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: randomUUID() });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  return { config, tx, tasks, ops, sse };
}

async function withLedger(test: (ledger: ReturnType<typeof openFixture>) => Promise<void> | void) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-steer-'));
  const ledger = openFixture(home);
  try {
    await test(ledger);
  } finally {
    ledger.tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function addWorkingTask(tasks: TaskRepository, id: string, runId: string) {
  const now = new Date().toISOString();
  const task: Task = { id, title: id, intent: id, clarifiedGoal: null, projectId: null, status: 'queued',
    executorId: 'pi', activeRunId: runId, workspaceMode: { kind: 'none' }, mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
    createdAt: now, updatedAt: now };
  tasks.insertTask(task);
  tasks.writeAheadQueuedRun(task, runId);
  return task;
}

const instruction = 'Improve the accompanying tests.';
const digest = steerDigest(instruction);

function addInstruction(tasks: TaskRepository, taskId: string, runId: string, id: string, meta: Record<string, unknown> = {}) {
  tasks.insertTimelineEvent({ id, taskId, runId: null, sourceChannel: 'web', externalMessageId: null,
    kind: 'user_message', content: instruction, steerConsumedByRunId: null, createdAt: new Date().toISOString(),
    metadata: { followUpMode: 'steer', followUpStatus: 'queued', queuedForAfterRunId: runId,
      v3SteerStatus: 'accepted', v3SteerDigest: digest, ...meta },
  });
}

const requestNote = (eventId: string, runId: string, batch: string) => ({ phase: 'request', batch, messages: [{ eventId, runId, digest }] });
const responseNote = (eventId: string, batch: string) => ({ phase: 'response', batch, eventIds: [eventId] });

describe('V3 applied steering and queued continuation', () => {
  it('binds the response to the exact input and isolates another task and a superseded Run over Local Bridge', async () => {
    await withLedger(async (ledger) => {
      const { config, tasks, tx } = ledger;
      addWorkingTask(tasks, 'task-a', 'run-a');
      addWorkingTask(tasks, 'task-b', 'run-b');
      tx.db.exec("UPDATE tasks SET status = 'running'; UPDATE runs SET status = 'running';");
      addInstruction(tasks, 'task-a', 'run-a', 'ev-steer-a');
      addInstruction(tasks, 'task-a', 'run-a', 'ev-steer-second');
      addInstruction(tasks, 'task-b', 'run-b', 'ev-steer-b');
      const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, new MemoryRepository(tx), tasks,
        { onSteeringEvidence: (input, scope) => observeSteering(ledger, scope, input) });
      await bridge.start();
      const secret = (runId: string, taskId: string) => JSON.parse(readFileSync(
        bridge.issueCapability(runId, null, taskId, { requireLiveRun: true }), 'utf8')).secret as string;
      const post = (cap: string, input: object) => new Promise<{ status?: number; payload: unknown }>((resolve, reject) => {
        const req = request({ socketPath: config.bridgeSocketPath, path: '/bridge/steering-evidence', method: 'POST',
          headers: { 'x-pegas-cap': cap, 'content-type': 'application/json' } }, async (res) => {
          try {
            const body = (await Array.fromAsync(res)).join('');
            resolve({ status: res.statusCode, payload: JSON.parse(body) });
          } catch (error) { reject(error); }
        });
        req.on('error', reject).end(JSON.stringify(input));
      });
      try {
        const cap = secret('run-a', 'task-a');
        const first = requestNote('ev-steer-a', 'run-a', 'batch-one');
        expect(await post('incorrect', first)).toMatchObject({ status: 401 });
        expect(await post(cap, requestNote('ev-steer-b', 'run-b', 'batch-one'))).toMatchObject({ payload: { admitted: [] } });
        expect(await post(cap, { ...first, messages: [{ ...first.messages[0], digest: steerDigest('changed') }] }))
          .toMatchObject({ payload: { admitted: [] } });
        expect(await post(cap, first)).toMatchObject({ payload: { admitted: ['ev-steer-a'], observed: ['ev-steer-a'] } });
        await post(cap, responseNote('ev-steer-a', 'wrong-batch'));
        expect(tasks.getTimelineEventById('ev-steer-a')?.metadata.v3SteerStatus).toBe('requesting');
        await post(cap, responseNote('ev-steer-a', 'batch-one'));
        expect(tasks.getTimelineEventById('ev-steer-a')).toMatchObject({ steerConsumedByRunId: 'run-a', metadata: { v3SteerStatus: 'applied' } });
        await post(cap, requestNote('ev-steer-second', 'run-a', 'batch-two'));
        finishSteering(ledger, { taskId: 'task-a', runId: 'run-a' });
        const task = tasks.getTask('task-a')!;
        tasks.writeAheadQueuedRun(task, 'run-resumed');
        tx.db.exec("UPDATE tasks SET status = 'running' WHERE id = 'task-a'; UPDATE runs SET status = 'running' WHERE id = 'run-resumed';");
        expect(await post(cap, responseNote('ev-steer-second', 'batch-two'))).toMatchObject({ status: 409 });
        const resumed = secret('run-resumed', 'task-a');
        const history = [...first.messages, ...requestNote('ev-steer-second', 'run-a', 'batch-two').messages];
        expect(await post(resumed, { phase: 'request', batch: 'resume', messages: history }))
          .toMatchObject({ payload: { admitted: ['ev-steer-a'], observed: [] } });
        expect(await post(resumed, { phase: 'history', messages: history }))
          .toMatchObject({ payload: { admitted: ['ev-steer-a'], observed: [] } });
        expect(tasks.getTimelineEventById('ev-steer-second')).toMatchObject({ steerConsumedByRunId: null, metadata: { v3SteerStatus: 'unknown' } });
      } finally {
        await bridge.close();
      }
    });
  });

  it('recovers one durable follow-up Run with its original attachments and leaves ambiguous delivery out', async () => {
    await withLedger(async (ledger) => {
      const { config, tasks, tx, ops, sse } = ledger;
      addWorkingTask(tasks, 'task-a', 'run-parent');
      const attachment = saveUploadedAttachment(config.inboxFilesDir, {
        filename: 'checks.txt', mimeType: 'text/plain', base64: Buffer.from('follow-up fixture').toString('base64'),
      });
      addInstruction(tasks, 'task-a', 'run-parent', 'ev-not-sent');
      addInstruction(tasks, 'task-a', 'run-parent', 'ev-unconfirmed', { v3SteerStatus: 'requesting' });
      addInstruction(tasks, 'task-a', 'run-parent', 'ev-appended', {
        followUpMode: 'append', v3SteerStatus: null, attachments: [attachment], workspacePolicy: 'read_only',
      });
      finishSteering(ledger, { taskId: 'task-a', runId: 'run-parent' }, ['ev-not-sent', 'ev-unconfirmed']);
      tx.db.exec("UPDATE tasks SET status = 'completed'; UPDATE runs SET status = 'succeeded';");
      const manager = new RunManager({
        stores: { projects: new ProjectRepository(tx), tasks, ops },
        runtime: { config, executors: new ExecutorRegistry() },
        control: { sse },
      });
      const beforeRestart = vi.spyOn(manager, 'startRun').mockResolvedValue(undefined);
      recoverCompletedFollowUps(tx, manager);
      recoverCompletedFollowUps(tx, manager);
      expect(beforeRestart).toHaveBeenCalledTimes(1);
      const queued = tasks.listZombieRuns();
      expect(queued).toMatchObject([{ status: 'queued', parentRunId: 'run-parent', triggerInstruction: `${instruction}\n\n${instruction}` }]);
      const afterRestart = openFixture(config.homeDir);
      try {
        const retryContext = { ...afterRestart, policy: 'workspace_auto' as const };
        const run = afterRestart.tasks.getRun(queued[0]!.id)!;
        expect(afterRestart.ops.getKv(`run.workspace_policy.${run.id}`)).toBe('read_only');
        const startRun = vi.fn(async () => {});
        await recoverRoutedRun(config, afterRestart.tasks, { startRun, cancel: vi.fn() }, run, afterRestart.ops);
        expect(startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'task-a' }), run.id,
          run.triggerInstruction, [expect.objectContaining({ id: attachment.id, path: realpathSync(attachment.path) })], 'human',
          expect.objectContaining({ durableQueue: true, parentRunId: 'run-parent' }));
        for (const id of ['ev-not-sent', 'ev-appended']) {
          expect(afterRestart.tasks.getTimelineEventById(id)).toMatchObject({ steerConsumedByRunId: run.id, metadata: { followUpStatus: 'consumed_by_next_run' } });
        }
        expect(afterRestart.tasks.getTimelineEventById('ev-unconfirmed')).toMatchObject({ steerConsumedByRunId: null, metadata: { v3SteerStatus: 'unknown' } });
        afterRestart.tasks.markRunFailed(run.id, 'Fixture stopped after sending the queued instructions.');
        const firstRetry = queueRoutedFollowUpRetry(retryContext, 'task-a', run.id, 'run-routed-retry-one')!;
        afterRestart.tasks.markRunFailed(firstRetry.run.id, 'Fixture stopped again.');
        const retry = queueRoutedFollowUpRetry(retryContext, 'task-a', firstRetry.run.id, 'run-routed-retry-two')!;
        expect(afterRestart.ops.getKv(`run.workspace_policy.${retry.run.id}`)).toBe('read_only');
        await recoverRoutedRun(config, afterRestart.tasks, { startRun, cancel: vi.fn() }, retry.run, afterRestart.ops);
        expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'task-a' }), retry.run.id,
          run.triggerInstruction, [expect.objectContaining({ id: attachment.id, path: realpathSync(attachment.path) })], 'human',
          expect.objectContaining({ durableQueue: true, parentRunId: 'run-parent', triggerKind: 'retry_sibling' }));
        expect(afterRestart.tasks.getTimelineEventById('ev-appended')?.steerConsumedByRunId).toBe(run.id);
        afterRestart.tasks.markRunFailed(retry.run.id, 'Fixture will no longer have its attachment.');
        rmSync(attachment.path);
        expect(() => queueRoutedFollowUpRetry(retryContext, 'task-a', retry.run.id, 'run-routed-missing-attachment')).toThrow('附件已失效');
        expect(afterRestart.tasks.getTask('task-a')).toMatchObject({ activeRunId: retry.run.id, status: 'failed' });
      } finally {
        afterRestart.tx.close();
      }
    });
  });

  it('recovers received and interrupted requests as unknown without downgrading an applied instruction', async () => {
    await withLedger((ledger) => {
      const { tasks, tx } = ledger;
      addWorkingTask(tasks, 'task-a', 'run-a');
      addInstruction(tasks, 'task-a', 'run-a', 'ev-applied');
      addInstruction(tasks, 'task-a', 'run-a', 'ev-accepted');
      addInstruction(tasks, 'task-a', 'run-a', 'ev-requesting');
      const scope = { taskId: 'task-a', runId: 'run-a' };
      observeSteering(ledger, scope, requestNote('ev-applied', 'run-a', 'one'));
      observeSteering(ledger, scope, responseNote('ev-applied', 'one'));
      observeSteering(ledger, scope, requestNote('ev-requesting', 'run-a', 'two'));
      recoverRoutedSteers(tx, tasks);
      expect(tasks.getTimelineEventById('ev-accepted')?.metadata.v3SteerStatus).toBe('unknown');
      expect(tasks.getTimelineEventById('ev-requesting')?.metadata.v3SteerStatus).toBe('unknown');
      expect(tasks.getTimelineEventById('ev-applied')?.metadata.v3SteerStatus).toBe('applied');
      expect(tasks.listPendingFollowUps('task-a', true)).toEqual([]);
    });
  });

  it('carries confirmed queued input on a retry while preserving unresolved old instructions', async () => {
    await withLedger(({ tasks, config, tx, ops, sse }) => {
      const task = addWorkingTask(tasks, 'task-a', 'run-old');
      const old = { taskId: task.id, runId: 'run-old' };
      const append = { followUpMode: 'append', v3SteerStatus: null };
      addInstruction(tasks, task.id, old.runId, 'ev-replaced', append);
      expect(flagReplacedSteering(tasks, old)).toEqual(['ev-replaced']);
      expect(flagReplacedSteering(tasks, old)).toEqual([]);

      tasks.writeAheadQueuedRun(task, 'run-failed', { parentRunId: old.runId, triggerKind: 'rework_child' });
      const failed = { taskId: task.id, runId: 'run-failed' };
      addInstruction(tasks, task.id, failed.runId, 'ev-unsent', append);
      addInstruction(tasks, task.id, failed.runId, 'ev-unknown', { v3SteerStatus: 'unknown' });
      expect(canRetryStoredRun({ config, tasks, ops }, failed.runId)).toBe(false);
      ops.setKv(runInputKey(failed.runId), { attachments: [], redirectedGoal: 'Keep the approved direction.' });
      expect(canRetryStoredRun({ config, tasks, ops }, failed.runId)).toBe(true);
      tasks.writeAheadQueuedRun(task, 'run-retry', { parentRunId: failed.runId, triggerKind: 'retry_sibling' });
      carryQueuedSteering(tasks, failed, 'run-retry');

      tx.db.exec("UPDATE tasks SET status = 'completed'; UPDATE runs SET status = 'succeeded';");
      const manager = new RunManager({
        stores: { projects: new ProjectRepository(tx), tasks, ops },
        runtime: { config, executors: new ExecutorRegistry() },
        control: { sse },
      });
      const start = vi.spyOn(manager, 'startRun').mockResolvedValue(undefined);
      recoverCompletedFollowUps(tx, manager);
      const continuation = tasks.getTask(task.id)?.activeRunId;
      expect(start).toHaveBeenCalledTimes(1);
      expect(tasks.getTimelineEventById('ev-unsent')).toMatchObject({
        steerConsumedByRunId: continuation, metadata: { queuedForAfterRunId: 'run-retry' },
      });
      expect(tasks.getTimelineEventById('ev-unknown')).toMatchObject({
        steerConsumedByRunId: null, metadata: { queuedForAfterRunId: 'run-failed', v3SteerStatus: 'unknown' },
      });
      expect(tasks.getTimelineEventById('ev-replaced')).toMatchObject({
        steerConsumedByRunId: null, metadata: { queuedForAfterRunId: old.runId, followUpNeedsReview: true },
      });
    });
  });

  it('projects durable follow-up state instead of replaying stale acceptance flags', async () => {
    await withLedger(({ tasks }) => {
      const task = addWorkingTask(tasks, 'task-a', 'run-a');
      addInstruction(tasks, task.id, 'run-a', 'ev-follow-up');
      const receipt: Receipt = {
        statusCode: 200, body: {
          task, route: 'task', reply: '已接收插话', originEventId: 'ev-follow-up',
          followUpMode: 'steer', steerAccepted: true, queued: true, routerTrace: { stage: 0, systemPrompt: '', userPrompt: '', rawResponse: '', decision: null },
        },
      };
      const replay = () => projectRoutingReceipt({ tasks }, receipt).body;
      tasks.updateTimelineEventMetadata('ev-follow-up', { v3SteerStatus: 'unknown', followUpStatus: 'cancelled' });
      expect(replay()).toMatchObject({ deliveryState: 'unknown', queued: false, reply: '已放弃继续跟进。原插话是否送达仍未确认。' });
      expect(replay()).not.toHaveProperty('steerAccepted');
      tasks.updateTimelineEventMetadata('ev-follow-up', { v3SteerStatus: null, followUpMode: 'append', followUpStatus: 'queued' });
      flagReplacedSteering(tasks, { taskId: task.id, runId: 'run-a' });
      expect(replay()).toMatchObject({ followUpMode: 'append', queued: false, reply: '旧轮已替换，跟进待处理。' });
      expect(replay()).not.toHaveProperty('steerAccepted');
      tasks.writeAheadQueuedRun(task, 'run-next', { parentRunId: 'run-a', triggerKind: 'rework_child' });
      tasks.updateTimelineEventMetadata('ev-follow-up', { followUpNeedsReview: false, followUpStatus: 'consumed_by_next_run' }, 'run-next');
      expect(replay()).toMatchObject({ followUpMode: 'append', queued: false, reply: '已接续追加。' });
      expect(replay()).not.toHaveProperty('steerAccepted');
    });
  });

  it('continues appends across approval resume and keeps an unrelated replaced turn out of the next Run', async () => {
    await withLedger(({ config, tasks, tx, ops, sse }) => {
      const task = addWorkingTask(tasks, 'task-a', 'run-cancelled');
      const append = { followUpMode: 'append', v3SteerStatus: null };
      addInstruction(tasks, task.id, 'run-cancelled', 'ev-old', append);
      tasks.writeAheadQueuedRun(task, 'run-rework', { parentRunId: 'run-cancelled', triggerKind: 'rework_child' });
      addInstruction(tasks, task.id, 'run-rework', 'ev-after-resume', append);
      tasks.writeAheadQueuedRun(task, 'run-resume', { parentRunId: 'run-rework', triggerKind: 'resume_child' });
      tx.db.exec("UPDATE tasks SET status = 'completed'; UPDATE runs SET status = 'succeeded';");
      const manager = new RunManager({
        stores: { projects: new ProjectRepository(tx), tasks, ops },
        runtime: { config, executors: new ExecutorRegistry() },
        control: { sse },
      });
      vi.spyOn(manager, 'startRun').mockResolvedValue(undefined);
      recoverCompletedFollowUps(tx, manager);
      const next = tasks.getTask(task.id)?.activeRunId;
      expect(next).not.toBe('run-resume');
      expect(tasks.getTimelineEventById('ev-after-resume')?.steerConsumedByRunId).toBe(next);
      expect(tasks.getTimelineEventById('ev-old')?.steerConsumedByRunId).toBeNull();
    });
  });
});
