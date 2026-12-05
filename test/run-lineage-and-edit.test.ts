import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../packages/contracts/src/index.js';
import { handleEditMessage } from '../server/src/api/routes-message-edit.js';
import { handleExtendedRoutes } from '../server/src/api/routes-tasks.js';
import type { ServerDeps } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import type { ExecutionRequest, ExecutorEvent } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createMockRes() {
  let statusCode = 200;
  let body = '';
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    result: () => ({ status: statusCode, json: body ? JSON.parse(body) : null }),
  };
}

function makeEnv() {
  const home = mkdtempSync(join(tmpdir(), 'pegas-ui09-'));
  dirs.push(home);
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'ui09-token' });
  const tx = new TransactionManager(config.dbPath);
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  executors.register({
    id: 'mock',
    capabilities: { supportsNativeToolSearch: false, supportsNativeCodeMode: false, supportsResume: false },
    healthCheck: async () => ({ ok: true, detail: 'ok' }),
    startRun: async (request: ExecutionRequest) => ({
      runId: request.runId,
      pgid: process.pid,
      async *events(): AsyncIterable<ExecutorEvent> {
        yield { type: 'completed', summary: `Done ${request.runId}` };
      },
      steer: async () => undefined,
      resolveApproval: async () => undefined,
      cancel: async () => undefined,
    }),
  });
  const runManager = new RunManager(config, projects, tasks, ops, executors, sse);
  const deps = { config, tx, projects, tasks, ops, executors, runManager, sse } as unknown as ServerDeps;
  return { tx, tasks, ops, runManager, deps };
}

describe('UI-09 Run lineage tree and user message edit-and-resend', () => {
  it('requires a new instruction for V3 rework and binds retries to the failed Run policy', async () => {
    const { tx, tasks, ops, deps, runManager } = makeEnv();
    try {
      deps.config.piRpcBinary = 'pi';
      const settings = deps.settings = new SettingsService(ops, {});
      settings.update({ approvalPolicy: 'workspace_auto' });
      vi.spyOn(runManager, 'startRun').mockResolvedValue(undefined);
      const id = 'task-retry-policy';
      const failed = 'run-retry-failed';
      const previous = 'run-retry-base';
      const now = new Date().toISOString();
      const task: Task = {
        id, title: 'Read a test summary', intent: 'Read the summary', clarifiedGoal: null,
        projectId: null, workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
        executorId: 'pi', status: 'failed', mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
        activeRunId: failed, createdAt: now, updatedAt: now,
      };
      tasks.insertTask(task);
      tasks.writeAheadQueuedRun(task, previous);
      tasks.finishRun(previous, 'succeeded', 'Previous delivery', null);
      tasks.writeAheadQueuedRun(task, failed, { parentRunId: previous });
      tasks.finishRun(failed, 'failed', null, 'Read failed');
      tasks.updateTaskStatus(id, 'failed', failed);
      ops.setKv(`run.workspace_policy.${previous}`, 'workspace_auto');
      ops.setKv(`run.workspace_policy.${failed}`, 'read_only');
      const reopen = async (mock: ReturnType<typeof createMockRes>, body: object) => handleExtendedRoutes(
        { method: 'POST' } as IncomingMessage, mock.res, new URL(`http://localhost/v1/tasks/${id}/reopen`),
        deps, async () => ({ expectedFailedRunId: failed, ...body }),
      );
      for (const mode of ['unrecognized', 'rework_child']) {
        await expect(reopen(createMockRes(), { mode })).rejects.toMatchObject({ statusCode: 400 });
        expect(tasks.getTask(id)?.activeRunId).toBe(failed);
      }
      const retry = createMockRes();
      await reopen(retry, { mode: 'retry_sibling', baseRunId: previous });
      expect(ops.getKv(`run.workspace_policy.${retry.result().json.runId}`)).toBe('read_only');
    } finally {
      tx.close();
    }
  });

  it('keeps a V3 edit read-only while the superseded Run is stopping', async () => {
    const { tx, tasks, ops, deps, runManager } = makeEnv();
    const stopped = Promise.withResolvers<void>();
    try {
      deps.config.piRpcBinary = 'pi';
      const settings = deps.settings = new SettingsService(ops, {});
      settings.update({ approvalPolicy: 'read_only' });
      const cancelling = Promise.withResolvers<void>();
      vi.spyOn(runManager, 'cancel').mockImplementation(async () => {
        cancelling.resolve();
        await stopped.promise;
      });
      const start = vi.spyOn(runManager, 'startRun').mockResolvedValue(undefined);
      const now = new Date().toISOString();
      tasks.insertTask({
        id: 'task-edit-policy', title: 'Read a test summary', intent: 'Read the summary', clarifiedGoal: null,
        projectId: null, workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
        executorId: 'pi', status: 'running', mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
        activeRunId: 'run-edit-policy', createdAt: now, updatedAt: now,
      });
      tasks.insertTimelineEvent({
        id: 'event-edit-policy', taskId: 'task-edit-policy', runId: null, sourceChannel: 'web',
        externalMessageId: null, kind: 'user_message', content: 'Read the summary',
        steerConsumedByRunId: null, metadata: { taskOrigin: true }, createdAt: now,
      });
      const mock = createMockRes();
      const edit = handleEditMessage({} as IncomingMessage, mock.res, deps,
        async () => ({ text: 'Read the revised test summary' }), 'event-edit-policy');
      await cancelling.promise;
      settings.update({ approvalPolicy: 'workspace_auto' });
      stopped.resolve();
      await edit;
      const { runId } = mock.result().json;
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ id: 'task-edit-policy' }), runId, undefined, undefined,
        'human', expect.objectContaining({ triggerKind: 'edit_origin' }));
      expect(ops.getKv(`run.workspace_policy.${runId}`)).toBe('read_only');
    } finally {
      stopped.resolve();
      tx.close();
    }
  });

  it('records sibling retry and child rework lineage on task reopen', async () => {
    const { tx, tasks, deps } = makeEnv();
    try {
      const now = new Date().toISOString();
      tasks.insertTask({
        id: 'task-lin-1', projectId: null, title: 'Lineage task', intent: 'initial goal', clarifiedGoal: 'initial goal',
        workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
        executorId: 'mock', status: 'completed', mergedAt: null, reopenedCount: 0,
        upstreamTaskIds: [], activeRunId: 'run-init', createdAt: now, updatedAt: now,
      });
      tasks.insertRun({
        id: 'run-init', taskId: 'task-lin-1', executorId: 'mock', executionMode: 'standard', status: 'succeeded',
        parentRunId: null, triggerKind: 'initial', triggerInstruction: 'initial goal',
        pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: 'v1', errorMessage: null,
        startedAt: now, finishedAt: now, createdAt: now,
      });

      // 1. Sibling retry without instruction
      const retryMock = createMockRes();
      await handleExtendedRoutes(
        { method: 'POST' } as IncomingMessage, retryMock.res, new URL('http://localhost/v1/tasks/task-lin-1/reopen'),
        deps, async () => ({ mode: 'retry_sibling', baseRunId: 'run-init' }),
      );
      expect(retryMock.result().status).toBe(200);
      const retryRunId = retryMock.result().json.runId as string;
      await vi.waitFor(() => expect(tasks.getTask('task-lin-1')?.status).toBe('completed'));

      // 2. Child rework with instruction based on retryRunId
      const reworkMock = createMockRes();
      await handleExtendedRoutes(
        { method: 'POST' } as IncomingMessage, reworkMock.res, new URL('http://localhost/v1/tasks/task-lin-1/reopen'),
        deps, async () => ({ instruction: '补充错误处理', baseRunId: retryRunId }),
      );
      expect(reworkMock.result().status).toBe(200);
      const reworkRunId = reworkMock.result().json.runId as string;
      await vi.waitFor(() => expect(tasks.getTask('task-lin-1')?.status).toBe('completed'));

      const runs = tasks.listRunsByTask('task-lin-1');
      const retryRun = runs.find((r) => r.id === retryRunId)!;
      const reworkRun = runs.find((r) => r.id === reworkRunId)!;
      expect(retryRun.parentRunId).toBeNull();
      expect(retryRun.triggerKind).toBe('retry_sibling');
      expect(reworkRun.parentRunId).toBe(retryRunId);
      expect(reworkRun.triggerKind).toBe('rework_child');
      expect(reworkRun.triggerInstruction).toBe('补充错误处理');
    } finally {
      tx.close();
    }
  });

  it('versions pure chat edits locally and marks old user/assistant events superseded', async () => {
    const { tx, tasks, deps } = makeEnv();
    try {
      const now = new Date().toISOString();
      tasks.insertTimelineEvent({
        id: 'ev-u1', taskId: null, runId: null, sourceChannel: 'web', externalMessageId: null,
        kind: 'user_message', content: '什么是 WAL？', steerConsumedByRunId: null, metadata: {}, createdAt: now,
      });
      tasks.insertTimelineEvent({
        id: 'ev-a1', taskId: null, runId: null, sourceChannel: 'web', externalMessageId: null,
        kind: 'assistant_reply', content: '旧回答', steerConsumedByRunId: null, metadata: { replyToEventId: 'ev-u1' }, createdAt: now,
      });

      const mock = createMockRes();
      await handleEditMessage({} as IncomingMessage, mock.res, deps, async () => ({ text: '什么是 SQLite WAL 模式？' }), 'ev-u1');
      expect(mock.result().status).toBe(200);
      const payload = mock.result().json;
      expect(payload).toMatchObject({ route: 'chat', editGroupId: 'ev-u1', editVersion: 2 });

      const oldUser = tasks.getTimelineEventById('ev-u1')!;
      const oldReply = tasks.getTimelineEventById('ev-a1')!;
      const newUser = tasks.getTimelineEventById(payload.eventId)!;
      expect(oldUser.metadata.supersededByEventId).toBe(payload.eventId);
      expect(oldReply.metadata.supersededByEventId).toBe(payload.replyEventId);
      expect(newUser.content).toBe('什么是 SQLite WAL 模式？');
      expect(newUser.metadata.editGroupId).toBe('ev-u1');
      expect(newUser.metadata.editVersion).toBe(2);
    } finally {
      tx.close();
    }
  });

  it('launches edit_origin sibling Run for unmerged task, guards paused tasks, and derives new Task for merged task', async () => {
    const { tx, tasks, deps } = makeEnv();
    try {
      const now = new Date().toISOString();
      tasks.insertTask({
        id: 'task-edit', projectId: null, title: 'Orig', intent: 'orig', clarifiedGoal: 'orig',
        workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
        executorId: 'mock', status: 'completed', mergedAt: null, reopenedCount: 0,
        upstreamTaskIds: [], activeRunId: 'run-orig', createdAt: now, updatedAt: now,
      });
      tasks.insertTimelineEvent({
        id: 'ev-task-u1', taskId: 'task-edit', runId: null, sourceChannel: 'web', externalMessageId: null,
        kind: 'user_message', content: 'orig', steerConsumedByRunId: null, metadata: { taskOrigin: true }, createdAt: now,
      });

      // Unmerged edit -> edit_origin sibling Run on same task
      const editUnmerged = createMockRes();
      await handleEditMessage({} as IncomingMessage, editUnmerged.res, deps, async () => ({ text: 'revised goal' }), 'ev-task-u1');
      expect(editUnmerged.result().status).toBe(200);
      const editRunId = editUnmerged.result().json.runId as string;
      await vi.waitFor(() => expect(tasks.getTask('task-edit')?.status).toBe('completed'));
      expect(tasks.getTask('task-edit')?.clarifiedGoal).toBe('revised goal');
      const editRun = tasks.listRunsByTask('task-edit').find((r) => r.id === editRunId)!;
      expect(editRun.parentRunId).toBeNull();
      expect(editRun.triggerKind).toBe('edit_origin');
      expect(editRun.triggerInstruction).toBe('revised goal');

      // Paused task guard -> 409
      tasks.updateTaskStatus('task-edit', 'waiting_continue');
      const editPaused = createMockRes();
      await expect(
        handleEditMessage({} as IncomingMessage, editPaused.res, deps, async () => ({ text: 'should block' }), 'ev-task-u1'),
      ).rejects.toMatchObject({ statusCode: 409, code: 'budget_decision_required' });

      // Merged task edit -> derives a new Task with upstreamTaskIds
      tasks.updateTaskStatus('task-edit', 'completed');
      tasks.markTaskMerged('task-edit');
      const editMerged = createMockRes();
      await handleEditMessage({} as IncomingMessage, editMerged.res, deps, async () => ({ text: 'follow-up after merge' }), 'ev-task-u1');
      expect(editMerged.result().status).toBe(201);
      const derivedTask = editMerged.result().json.task;
      expect(derivedTask.id).not.toBe('task-edit');
      expect(derivedTask.upstreamTaskIds).toEqual(['task-edit']);
      await vi.waitFor(() => expect(tasks.getTask(derivedTask.id)?.status).toBe('completed'));
    } finally {
      tx.close();
    }
  });
});
