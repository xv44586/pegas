import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '@pegas/contracts';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import type { PegasConfig } from '../server/src/config.js';
import { ContextAssembler } from '../server/src/domain/context-assembler.js';
import type { LlmClient, LlmCompletionResult } from '../server/src/domain/llm-client.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { extractJsonObject, normalizeRouterPayload, PureRouterService } from '../server/src/domain/router-service.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import type { ExecutionRequest, ExecutorAdapter, ExecutorHandle } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeFakeLlm(responseText: string): LlmClient {
  return {
    async completeJson(): Promise<LlmCompletionResult> {
      return {
        content: responseText,
        provider: 'fake',
        model: 'router-mini',
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 0,
        estimatedCostUsd: 0.0001,
      };
    },
    async completeChat(): Promise<LlmCompletionResult> {
      return {
        content: 'chat reply',
        provider: 'fake',
        model: 'chat-main',
        inputTokens: 50,
        outputTokens: 20,
        cacheReadTokens: 0,
        estimatedCostUsd: 0.0001,
      };
    },
  } as unknown as LlmClient;
}

describe('RT-02 / RT-03 Router Follow-up Continuity, JSON Normalization & Full Trace Diagnostics', () => {
  it('parses markdown-fenced JSON, normalizes legacy subAction aliases, and records parseError on bad JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-rt-unit-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const masker = new PrivacyMasker();
    const ops = new OpsRepository(tx);
    const projectsRepo = new ProjectRepository(tx);
    const tasksRepo = new TaskRepository(tx, masker);

    // 1. Markdown-fenced JSON with legacy alias "reopen_delivery"
    const fenced = '```json\n{"action":"continue_task","taskId":"task-abc","subAction":"reopen_delivery","instruction":"路径已移至 /tmp/repo","confidence":0.93}\n```';
    const extracted = extractJsonObject(fenced);
    expect(extracted.ok).toBe(true);
    if (extracted.ok) {
      const normalized = normalizeRouterPayload(extracted.value, 'fallback');
      expect(normalized.subAction).toBe('reopen_unmerged');
    }

    const svc = new PureRouterService(makeFakeLlm(fenced), ops, dir);
    const now = new Date().toISOString();
    const project: Project = {
      id: 'pegas-v2',
      name: 'pegas-v2',
      description: 'Personal agent',
      workspacePaths: [{ alias: 'main', path: '/old/path/pegas', isPrimary: true }],
      worktreeBootstrapCmd: null,
      defaultExecutor: 'mock',
      mergePolicy: 'manual',
      allowedConnectionIds: [],
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const completedTask: Task = {
      id: 'task-abc',
      projectId: 'pegas-v2',
      title: '实现输入框附件菜单',
      intent: '实现输入框附件菜单',
      clarifiedGoal: '实现输入框附件菜单',
      workspaceMode: { kind: 'none' },
      workerProfile: 'coding',
      executionMode: 'standard',
      executorId: 'mock',
      status: 'completed',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: 'run-1',
      createdAt: now,
      updatedAt: now,
    };
    projectsRepo.upsert(project);
    tasksRepo.insertTask(completedTask);

    const outcome = await svc.enqueueRoute(
      { text: '我移动了他的位置，他现在在 /new/path/pegas' },
      [project],
      [completedTask],
      ['[任务交付 task=task-abc] 找不到仓库，请告诉我新路径'],
      { taskSummaries: { 'task-abc': '找不到仓库，请告诉我新路径' } },
    );

    expect(outcome.kind).toBe('decision');
    if (outcome.kind === 'decision') {
      expect(outcome.decision.action).toBe('continue_task');
      if (outcome.decision.action === 'continue_task') {
        expect(outcome.decision.taskId).toBe('task-abc');
        expect(outcome.decision.subAction).toBe('reopen_unmerged');
      }
    }
    expect(outcome.trace.parseError).toBeUndefined();
    expect(outcome.trace.userPrompt).toContain('/old/path/pegas');
    expect(outcome.trace.userPrompt).toContain('task-abc [completed/unmerged]');
    expect(outcome.trace.userPrompt).toContain('找不到仓库，请告诉我新路径');
    expect(outcome.trace.systemPrompt).toContain('reopen_unmerged');
    expect(outcome.trace.model).toBe('fake/router-mini');

    // 2. Malformed LLM output records parseError visibly instead of hiding it
    const badSvc = new PureRouterService(makeFakeLlm('sorry I cannot output json'), ops, dir);
    const badOutcome = await badSvc.enqueueRoute({ text: 'hello' }, [project], [completedTask], []);
    expect(badOutcome.trace.parseError).toContain('JSON object');
    expect(badOutcome.trace.decision.action).toBe('route_to_chat');

    tx.close();
  });

  it('reopens the recent unmerged task on path follow-up (and on mode=task), updates workDir, and injects previous run summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-rt-e2e-'));
    dirs.push(dir);
    const movedRepoDir = join(dir, 'pegas-workspace', 'pegas');
    mkdirSync(movedRepoDir, { recursive: true });
    const memDir = join(dir, 'memory');
    const projDir = join(dir, 'projects');
    const artDir = join(dir, 'artifacts');
    mkdirSync(memDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    mkdirSync(artDir, { recursive: true });

    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const masker = new PrivacyMasker();
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, masker);
    const ops = new OpsRepository(tx);
    const ambientGateway = 'http://127.0.0.1:1/v1';
    vi.stubEnv('PEGAS_LLM_BASE_URL', ambientGateway);
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input).startsWith(ambientGateway)) {
        return Promise.reject(new Error('Offline router test attempted to call the ambient model gateway.'));
      }
      return realFetch(input, init);
    });
    const settings = new SettingsService(ops, {});
    const sse = new SseHub();
    const assembler = new ContextAssembler(memDir, projDir, artDir, masker);

    const capturedRequests: ExecutionRequest[] = [];
    const recordingAdapter: ExecutorAdapter = {
      id: 'mock',
      async healthCheck() { return { ok: true }; },
      async startRun(req: ExecutionRequest): Promise<ExecutorHandle> {
        capturedRequests.push(req);
        return {
          pgid: null,
          async *events() {
            yield { type: 'completed', summary: `Run finished in ${req.workingDirectory}` };
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {},
        };
      },
    };
    const executors = new ExecutorRegistry();
    executors.register(recordingAdapter);

    const config: PegasConfig = {
      host: '127.0.0.1',
      port: 0,
      apiToken: 'rt-secret-token',
      homeDir: dir,
      dbPath: join(dir, 'pegas.sqlite'),
      memoryDir: memDir,
      projectsDir: projDir,
      artifactsDir: artDir,
      inboxFilesDir: join(dir, 'inbox'),
      worktreesDir: join(dir, 'worktrees'),
      toolsDir: join(dir, 'tools'),
      tmpDir: join(dir, 'tmp'),
      bridgeSocketPath: join(dir, 'bridge.sock'),
      maxConcurrentWorkers: 3,
      maxRunUsd: 1.5,
      maxRunToolSteps: 10,
      maxDailyUsd: 5,
    };

    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors, contextAssembler: assembler },
      control: { sse },
    });
    const { server } = createApiServer({ config, tx, projects, tasks, ops, settings, executors, runManager, sse });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: 'Bearer rt-secret-token', 'content-type': 'application/json' };

    try {
      const now = new Date().toISOString();
      projects.upsert({
        id: 'pegas-v2',
        name: 'pegas-v2',
        description: 'old path',
        workspacePaths: [{ alias: 'main', path: '/nonexistent/old/pegas', isPrimary: true }],
        worktreeBootstrapCmd: null,
        defaultExecutor: 'mock',
        mergePolicy: 'manual',
        allowedConnectionIds: [],
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      });

      // Seed Turn 1 completed task + delivery card asking for moved repo path
      tasks.insertTask({
        id: 'task-turn1',
        projectId: 'pegas-v2',
        title: '实现输入框附件菜单',
        intent: '给 pegas 输入框加上附件下拉菜单',
        clarifiedGoal: '给 pegas 输入框加上附件下拉菜单',
        workspaceMode: { kind: 'none' },
        workerProfile: 'coding',
        executionMode: 'standard',
        executorId: 'mock',
        status: 'completed',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-turn1',
        createdAt: now,
        updatedAt: now,
      });
      tasks.insertRun({
        id: 'run-turn1',
        taskId: 'task-turn1',
        executorId: 'mock',
        executionMode: 'standard',
        status: 'completed',
        pgid: null,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: '仓库不在允许目录内，请告诉我移动后的路径以继续实现附件菜单。',
        errorMessage: null,
        startedAt: now,
        finishedAt: now,
        createdAt: now,
      });
      tasks.insertTimelineEvent({
        id: 'ev-deliv1',
        taskId: 'task-turn1',
        runId: 'run-turn1',
        sourceChannel: 'web',
        externalMessageId: null,
        kind: 'delivery_card',
        content: '仓库不在允许目录内，请告诉我移动后的路径以继续实现附件菜单。',
        steerConsumedByRunId: null,
        metadata: {},
        createdAt: now,
      });

      // Turn 2: User supplies the moved directory path (without LLM configured -> exercises follow-up reopen)
      const res2 = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: `我移动了他的位置，他现在在${movedRepoDir}`, mode: 'auto' }),
      });
      expect(res2.status).toBe(200);
      const data2 = (await res2.json()) as { route: string; continued?: boolean; task: Task; routerTrace: { finalAction?: string; overriddenBy?: string } };
      expect(data2.route).toBe('task');
      expect(data2.continued).toBe(true);
      expect(data2.task.id).toBe('task-turn1');
      expect(data2.task.reopenedCount).toBe(1);
      expect(data2.routerTrace.finalAction).toBe('continue_task');
      // Must NOT create a duplicate orphan task!
      expect(tasks.listTasks(20)).toHaveLength(1);

      await vi.waitFor(() => expect(tasks.getTask(data2.task.id)?.status).toBe('completed'));
      expect(capturedRequests).toHaveLength(1);
      expect(capturedRequests[0]!.workingDirectory).toBe(movedRepoDir);
      expect(capturedRequests[0]!.context.taskBrief).toContain('给 pegas 输入框加上附件下拉菜单');
      expect(capturedRequests[0]!.context.taskBrief).toContain(movedRepoDir);
      expect(capturedRequests[0]!.context.upstreamDeliveries.some((u) => u.summary.includes('移动后的路径'))).toBe(true);

      // Turn 3: After a DONE_WITH_CONCERNS delivery describing a follow-up gap, user says "那你帮我把这个需求加一下"
      const deliv3Text = 'DONE_WITH_CONCERNS: 附件菜单已完成。连接器部分目前只能展示状态，Pegas 现有后端尚无浏览 Gmail、飞书连接器内容接口，这一部分仍需要后续打通。';
      tasks.insertRun({
        id: 'run-turn2-done',
        taskId: 'task-turn1',
        executorId: 'mock',
        executionMode: 'standard',
        status: 'succeeded',
        pgid: null,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: movedRepoDir,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: deliv3Text,
        errorMessage: null,
        startedAt: new Date(Date.now() + 1000).toISOString(),
        finishedAt: new Date(Date.now() + 2000).toISOString(),
        createdAt: new Date(Date.now() + 1000).toISOString(),
      });
      tasks.updateTaskStatus('task-turn1', 'completed');
      tasks.insertTimelineEvent({
        id: 'ev-deliv3',
        taskId: 'task-turn1',
        runId: 'run-turn2-done',
        sourceChannel: 'web',
        externalMessageId: null,
        kind: 'delivery_card',
        content: deliv3Text,
        steerConsumedByRunId: null,
        metadata: {},
        createdAt: new Date(Date.now() + 2000).toISOString(),
      });

      const res3 = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '那你帮我把这个需求加一下', mode: 'auto' }),
      });
      expect(res3.status).toBe(201);
      const data3 = (await res3.json()) as { route: string; continued?: boolean; task: Task; routerTrace: { finalAction?: string } };
      expect(data3.route).toBe('task');
      expect(data3.continued).toBe(true);
      expect(data3.task.projectId).toBe('pegas-v2');
      expect(data3.task.upstreamTaskIds).toContain('task-turn1');
      expect(data3.task.clarifiedGoal).toContain('给 pegas 输入框加上附件下拉菜单');
      expect(data3.task.clarifiedGoal).toContain('那你帮我把这个需求加一下');

      await vi.waitFor(() => expect(tasks.getTask(data3.task.id)?.status).toBe('completed'));
      expect(capturedRequests).toHaveLength(2);
      const req3 = capturedRequests[1]!;
      expect(req3.context.upstreamDeliveries.some((u) => u.summary.includes('浏览 Gmail、飞书连接器内容接口'))).toBe(true);
      expect(fetchSpy.mock.calls.some(([input]) => String(input).startsWith(ambientGateway))).toBe(false);
    } finally {
      server.close();
      tx.close();
    }
  });
});
