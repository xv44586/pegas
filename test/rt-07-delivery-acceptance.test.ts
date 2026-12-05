import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ProjectSchema, type Task } from '../packages/contracts/src/index.js';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { publishWorkerDelivery } from '../server/src/domain/conversation-delivery.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { noteWorkspaceStopped, prepareRunWorkspace } from '../server/src/executor/run-workspace.js';
import { WorktreeManager } from '../server/src/executor/worktree-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const taskId = 'task-acceptance-fixture';

function git(directory: string, ...args: string[]) {
  return execFileSync('git', ['-C', directory, '-c', 'user.name=Pegas Test', '-c', 'user.email=pegas@example.invalid', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function withServer(run: (fixture: {
  tasks: TaskRepository;
  ops: OpsRepository;
  projects: ProjectRepository;
  home: string;
  deliver: (runId: string, alreadyStarted?: boolean) => void;
  post: (path: string, body: unknown) => Promise<Response>;
  detail: () => Promise<unknown>;
}) => Promise<void>, holdSteer?: RunManager['steer']) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-delivery-review-'));
  const config = loadConfig({ PEGAS_HOME: join(home, 'data'), PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: 'local-delivery-fixture' });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const projects = new ProjectRepository(tx);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  const runManager = holdSteer ? new RunManager({ stores: { projects, tasks, ops }, runtime: { config, executors }, control: { sse } }) : undefined;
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
      tasks, ops, projects, home,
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
  it('keeps a Git-merged development task open for rework until the user accepts its delivery', async () => {
    await withServer(async ({ home, tasks, projects, ops, post, deliver, detail }) => {
      const repo = join(home, 'project');
      mkdirSync(repo);
      git(repo, 'init', '-b', 'trunk');
      git(repo, 'commit', '--allow-empty', '-m', 'Initial project');
      const worktreesDir = join(home, 'owned-worktrees');
      mkdirSync(worktreesDir);
      const worktrees = new WorktreeManager(worktreesDir);
      const original = tasks.getTask(taskId)!;
      const project = ProjectSchema.parse({ id: 'project-development', name: 'Delivery fixture', defaultExecutor: 'pi',
        workspacePaths: [{ alias: 'main', path: repo, isPrimary: true }], createdAt: original.createdAt, updatedAt: original.updatedAt });
      projects.upsert(project);
      tasks.updateTaskWorkspace(taskId, { projectId: project.id, workspaceMode: { kind: 'git_worktree', repoPath: repo, baseBranch: 'trunk' } });

      const openWorkspace = async (id: string, runId: string) => {
        const run = tasks.getRun(runId)!;
        expect(tasks.claimQueuedRun(id, runId)).toBe(true);
        return (await prepareRunWorkspace({
          task: tasks.getTask(id)!, runId, projects, tasks, ops, homeDir: join(home, 'data'), candidateRoot: worktreesDir, worktrees,
          runOpts: { triggerKind: run.triggerKind, parentRunId: run.parentRunId },
        }))!;
      };
      const newInstruction = async (runId: string, text: string) => {
        const response = await post('/v1/messages', { text, taskId, expectedRunId: runId });
        return { status: response.status, payload: await response.json() };
      };
      const initialRun = 'run-first-development-delivery';
      tasks.writeAheadQueuedRun(tasks.getTask(taskId)!, initialRun);
      const originalWorkspace = await openWorkspace(taskId, initialRun);
      writeFileSync(join(originalWorkspace.workDir, 'delivery.txt'), 'Delivered code\n');
      git(originalWorkspace.workDir, 'add', 'delivery.txt');
      git(originalWorkspace.workDir, 'commit', '-m', 'Deliver code');
      deliver(initialRun, true);
      noteWorkspaceStopped(ops, initialRun);
      expect(tasks.getTask(taskId)?.mergedAt).toBeNull();
      const writtenAcceptance = await newInstruction(initialRun, '这次交付我验收通过。');
      expect(writtenAcceptance).toMatchObject({
        status: 200, payload: { continued: false, reply: expect.stringContaining('点击「验收」'), task: { id: taskId, mergedAt: null } },
      });
      expect(tasks.listRunsByTask(taskId)).toHaveLength(1);

      git(repo, 'merge', '--ff-only', originalWorkspace.branchName!);
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(originalWorkspace.workDir, 'rev-parse', 'HEAD'));
      expect(await detail()).toMatchObject({ acceptanceRunId: initialRun, task: { mergedAt: null } });
      const rework = await newInstruction(initialRun, 'Add a boundary regression');
      expect(rework).toMatchObject({ status: 200, payload: { continued: true, task: { id: taskId, mergedAt: null } } });
      const secondRun = rework.payload.task.activeRunId;
      expect(tasks.getRun(secondRun)).toMatchObject({ parentRunId: initialRun, triggerKind: 'rework_child' });
      expect((await openWorkspace(taskId, secondRun)).workDir).toBe(originalWorkspace.workDir);
      deliver(secondRun, true);
      noteWorkspaceStopped(ops, secondRun);

      git(repo, 'worktree', 'remove', originalWorkspace.workDir);
      const afterRemoval = await newInstruction(secondRun, 'Add a separate integration check');
      expect(afterRemoval).toMatchObject({ status: 200, payload: { task: { id: taskId } } });
      const thirdRun = afterRemoval.payload.task.activeRunId;
      const rebuilt = await openWorkspace(taskId, thirdRun);
      expect(rebuilt.workDir).not.toBe(originalWorkspace.workDir);
      expect(git(rebuilt.workDir, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'HEAD'));
      deliver(thirdRun, true);
      noteWorkspaceStopped(ops, thirdRun);
      expect((await post(`/v1/tasks/${taskId}/merge`, { expectedRunId: thirdRun })).status).toBe(200);
      const acceptance = tasks.getTask(taskId)?.mergedAt;
      expect(acceptance).toBeTruthy();
      const derived = await newInstruction(thirdRun, 'Add a report download');
      expect(derived).toMatchObject({ status: 201, payload: { task: { projectId: project.id, upstreamTaskIds: [taskId], mergedAt: null } } });
      expect(derived.payload.task.id).not.toBe(taskId);
      expect(tasks.getTask(taskId)).toMatchObject({ status: 'completed', mergedAt: acceptance, activeRunId: thirdRun });
    });
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('reopens an unaccepted %s personal task in place', async (status) => {
    await withServer(async ({ tasks, post, deliver }) => {
      const task = tasks.getTask(taskId)!;
      const runId = 'run-personal';
      tasks.writeAheadQueuedRun(task, runId);
      expect(tasks.claimQueuedRun(taskId, runId)).toBe(true);
      if (status === 'completed') deliver(runId, true);
      else {
        tasks.finishRun(runId, status, null, null);
        tasks.updateTaskStatus(taskId, status, runId);
      }
      const response = await post('/v1/messages', { text: 'Update my packing checklist', taskId, expectedRunId: runId });
      expect(response.status).toBe(200);
      const receipt = await response.json();
      expect(receipt).toMatchObject({ continued: true, task: { id: taskId, projectId: null, mergedAt: null, status: 'queued' } });
      expect(tasks.getRun(receipt.task.activeRunId)).toMatchObject({ parentRunId: runId, triggerKind: 'rework_child' });
      expect(tasks.getRun(runId)?.status).toBe(status === 'completed' ? 'succeeded' : status);
    });
  });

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
      const reopened = await post(path + '/reopen', { expectedRunId: 'run-current' });
      expect(reopened.status).toBe(409);
      expect(await reopened.json()).toMatchObject({ error: 'task_already_accepted' });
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
