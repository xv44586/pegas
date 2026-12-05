import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../packages/contracts/src/index.js';
import { handleExtendedRoutes } from '../server/src/api/routes-tasks.js';
import { createApiServer, type ServerDeps } from '../server/src/api/server.js';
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
  const runManager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config, executors },
    control: { sse },
  });
  const deps = { config, tx, projects, tasks, ops, executors, runManager, sse } as unknown as ServerDeps;
  return { tx, tasks, ops, runManager, deps };
}

describe('UI-09 Run lineage and read-only message history', () => {
  it.each([false, true])('rejects the retired edit route without rewriting history or running work (V3: %s)', async (routingV3) => {
    const { tx, tasks, ops, deps, runManager } = makeEnv();
    if (routingV3) deps.config.piRpcBinary = 'pi';
    const settings = deps.settings = new SettingsService(ops, {});
    const getProvider = vi.spyOn(settings, 'getActiveProvider');
    const start = vi.spyOn(runManager, 'startRun').mockResolvedValue(undefined);
    const cancel = vi.spyOn(runManager, 'cancel').mockResolvedValue(undefined);
    const broadcast = vi.spyOn(deps.sse, 'broadcast');
    const { server } = createApiServer(deps);
    try {
      const at = '2026-12-04T12:00:00.000Z';
      for (const [id, status, mergedAt] of [['running', 'running', null], ['accepted', 'completed', at]] as const) {
        const task: Task = {
          id, title: 'Existing task', intent: 'Original goal', clarifiedGoal: 'Original goal',
          projectId: null, workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
          executorId: 'mock', status, mergedAt, reopenedCount: 0, upstreamTaskIds: [],
          activeRunId: `run-${id}`, createdAt: at, updatedAt: at,
        };
        tasks.insertTask(task);
        tasks.writeAheadQueuedRun(task, `run-${id}`, { triggerKind: 'edit_origin', triggerInstruction: 'Original goal' });
        if (mergedAt) tasks.finishRun(`run-${id}`, 'succeeded', 'Previously accepted result', null);
      }
      for (const [id, taskId, content, metadata] of [
        ['chat', null, 'Original conversation', { supersededByEventId: 'chat-v2' }],
        ['chat-v2', null, 'Preserved revision', { editGroupId: 'chat', editVersion: 2 }],
        ['msg-running', 'running', 'Running instruction', { taskOrigin: true }],
        ['msg-accepted', 'accepted', 'Accepted instruction', { taskOrigin: true }],
      ] as const) {
        tasks.insertTimelineEvent({ id, taskId, runId: null, sourceChannel: 'web', externalMessageId: null,
          kind: 'user_message', content, steerConsumedByRunId: null, metadata, createdAt: at });
      }
      tasks.insertTimelineEvent({ id: 'chat-reply', taskId: null, runId: null, sourceChannel: 'web', externalMessageId: null,
        kind: 'assistant_reply', content: 'Preserved response', steerConsumedByRunId: null,
        metadata: { replyToEventId: 'chat-v2' }, createdAt: at });
      const before = { events: tasks.listTimelineEvents(), tasks: tasks.listTasks(),
        running: tasks.listRunsByTask('running'), accepted: tasks.listRunsByTask('accepted') };
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const headers = { authorization: `Bearer ${deps.config.apiToken}`, 'content-type': 'application/json' };
      for (const eventId of ['chat-v2', 'msg-running', 'msg-accepted', '%E0%A4%A']) {
        const response = await fetch(`${base}/v1/messages/${eventId}/edit`, {
          method: 'POST', headers, body: JSON.stringify({ text: 'Do not dispatch this revision' }),
        });
        expect.soft(response.status).toBe(404);
      }
      expect.soft(tasks.listTimelineEvents()).toEqual(before.events);
      expect.soft(tasks.listTasks()).toEqual(before.tasks);
      expect.soft(tasks.listRunsByTask('running')).toEqual(before.running);
      expect.soft(tasks.listRunsByTask('accepted')).toEqual(before.accepted);
      expect.soft(getProvider).not.toHaveBeenCalled();
      expect.soft(start).not.toHaveBeenCalled();
      expect.soft(cancel).not.toHaveBeenCalled();
      expect.soft(broadcast).not.toHaveBeenCalled();

      const timeline = await (await fetch(`${base}/v1/timeline`, { headers })).json();
      expect(timeline.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'chat', content: 'Original conversation', metadata: { supersededByEventId: 'chat-v2' } }),
        expect.objectContaining({ id: 'chat-v2', content: 'Preserved revision', metadata: { editGroupId: 'chat', editVersion: 2 } }),
        expect.objectContaining({ id: 'chat-reply', content: 'Preserved response', metadata: { replyToEventId: 'chat-v2' } }),
      ]));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
    }
  });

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
});
