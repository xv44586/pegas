import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { resolveBudgetContinuation } from '../server/src/api/resolve-budget-continuation.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import type { ExecutionRequest, ExecutorEvent } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { parkWorkerAtToolBudget } from '../server/src/executor/worker-budget-continuation.js';
import { WorkerStepBudget } from '../server/src/executor/worker-step-budget.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

it('warns at 180 of 200 steps and persists the three budget decisions through HTTP and SQLite', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-budget-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'local-budget-test' });
  const tx = new TransactionManager(config.dbPath);
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  const requests: ExecutionRequest[] = [];
  const warnings: string[] = [];
  const cancellations: string[] = [];
  executors.register({
    id: 'mock',
    async healthCheck() { return { ok: true }; },
    async startRun(req) {
      requests.push(req);
      let asked = false;
      return {
        pgid: null,
        async *events(): AsyncIterable<ExecutorEvent> {
          for (let i = 1; i <= req.budgetLimits.maxToolSteps; i += 1) {
            yield { type: 'tool_start', callId: String(i), toolName: 'read', argsPreview: `file-${i}.ts` };
            yield { type: 'tool_end', callId: String(i), ok: true, outputPreview: `concrete evidence ${i}` };
            if (asked && requests.length === 1) {
              asked = false;
              yield { type: 'text_delta', text: '[PEGAS_PROGRESS]{"completed":["路由逻辑已定位"],' };
              yield { type: 'text_delta', text: '"remaining":["核实测试覆盖"]}[/PEGAS_PROGRESS]' };
            }
          }
        },
        async steer(note) { asked = true; warnings.push(note); },
        async resolveApproval() {},
        async cancel() { cancellations.push(req.runId); },
      };
    },
  });
  const runManager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config, executors },
    control: { sse },
  });
  const { server } = createApiServer({ config, tx, projects, tasks, ops, executors, runManager, sse });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = (path: string, body?: object) => fetch(base + path, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const start = await call('/v1/messages', { text: '调查 Router 及测试', mode: 'task' });
    expect(start.status).toBe(201);
    const { task } = await start.json();
    const waitForPause = async (runId: string) => {
      await vi.waitFor(() => {
        expect(tasks.getTask(task.id)).toMatchObject({ status: 'waiting_continue', activeRunId: runId });
        expect(runManager.activeCount()).toBe(0);
      });
      const response = await call('/v1/approvals');
      const { approvals } = await response.json();
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({ actionKind: 'budget_override', runId });
      return approvals[0];
    };
    const first = await waitForPause(task.activeRunId);
    expect(requests[0]!.budgetLimits.maxToolSteps).toBe(200);
    expect(warnings).toEqual([expect.stringContaining('180/200')]);
    expect(JSON.parse(first.payloadPreview).budgetPause).toMatchObject({
      steps: 200, limit: 200, workerReported: true,
      progress: { completed: expect.arrayContaining(['路由逻辑已定位', expect.stringContaining('concrete evidence 199')]), remaining: ['核实测试覆盖'] },
    });
    expect(readFileSync(join(config.artifactsDir, task.id, 'progress.md'), 'utf8')).toMatch(/路由逻辑已定位[\s\S]*核实测试覆盖/);
    const reloaded = new TransactionManager(config.dbPath);
    try {
      expect(new TaskRepository(reloaded, new PrivacyMasker()).getTask(task.id)?.status).toBe('waiting_continue');
      expect(new OpsRepository(reloaded).listPendingApprovals().map((entry) => entry.id)).toEqual([first.id]);
      expect(reloaded.currentSchemaVersion()).toBe(tx.currentSchemaVersion());
    } finally {
      reloaded.close();
    }
    expect((await (await call('/v1/timeline')).json()).events).toContainEqual(expect.objectContaining({ kind: 'budget_progress', runId: task.activeRunId }));
    expect((await call(`/v1/tasks/${task.id}/reopen`, {})).status).toBe(409);
    expect((await call(`/v1/approvals/${first.id}/resolve`, { decision: 'approved' })).status).toBe(409);
    expect((await call(`/v1/approvals/${first.id}/budget`, { action: 'extend', steps: 101 })).status).toBe(400);
    const dailyBudget = config.maxDailyUsd;
    config.maxDailyUsd = 0;
    try {
      expect((await call(`/v1/approvals/${first.id}/budget`, { action: 'extend', steps: 3 })).status).toBe(409);
      expect(tasks.getTask(task.id)?.status).toBe('waiting_continue');
    } finally {
      config.maxDailyUsd = dailyBudget;
    }

    const extend = { action: 'extend', steps: 3 };
    const duplicate = await Promise.all([call(`/v1/approvals/${first.id}/budget`, extend), call(`/v1/approvals/${first.id}/budget`, extend)]);
    expect(duplicate.map((response) => response.status).sort()).toEqual([200, 409]);
    const secondRunId = (await duplicate.find((response) => response.ok)!.json()).resumedRunId;
    const second = await waitForPause(secondRunId);
    expect(requests[1]!.budgetLimits.maxToolSteps).toBe(3);
    expect(requests[1]!.context.taskBrief).toContain('核实测试覆盖');
    expect(JSON.parse(second.payloadPreview).budgetPause).toMatchObject({
      steps: 3, workerReported: false, progress: { completed: [expect.stringContaining('concrete evidence 1'), expect.stringContaining('concrete evidence 2')] },
    });

    const narrowed = await call(`/v1/approvals/${second.id}/budget`, { action: 'narrow_scope', scope: '只核实测试覆盖' });
    expect(narrowed.status).toBe(200);
    const third = await waitForPause((await narrowed.json()).resumedRunId);
    expect(tasks.getTask(task.id)?.clarifiedGoal).toBe('只核实测试覆盖');
    expect(requests[2]!.budgetLimits.maxToolSteps).toBe(200);
    expect(requests.map((req) => req.workingDirectory)).toEqual(Array(3).fill(requests[0]!.workingDirectory));
    expect(cancellations).toHaveLength(3);

    const accepted = await call(`/v1/approvals/${third.id}/budget`, { action: 'accept_partial' });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ resumedRunId: null });
    expect(tasks.getTask(task.id)?.status).toBe('completed');
    expect(requests).toHaveLength(3);
    expect((await (await call('/v1/timeline')).json()).events).toContainEqual(
      expect.objectContaining({ kind: 'delivery_card', metadata: expect.objectContaining({ partial: true }) }),
    );
    expect((await (await call('/v1/approvals')).json()).approvals).toEqual([]);
    expect((await call(`/v1/approvals/${third.id}/budget`, { action: 'accept_partial' })).status).toBe(409);

    const another = await call('/v1/messages', { text: '检查预算续跑故障恢复', mode: 'task' });
    const nextTask = (await another.json()).task;
    await vi.waitFor(() => expect(tasks.getTask(nextTask.id)?.status).toBe('waiting_continue'));
    const interrupted = ops.listPendingApprovals()[0]!;
    const pendingLauncher = vi.spyOn(runManager, 'startRun').mockResolvedValueOnce(undefined);
    const launch = await call(`/v1/approvals/${interrupted.id}/budget`, { action: 'extend', steps: 5 });
    pendingLauncher.mockRestore();
    expect(launch.status).toBe(200);
    const { resumedRunId } = await launch.json();
    expect(tasks.listZombieRuns()).toContainEqual(expect.objectContaining({ id: resumedRunId, status: 'queued' }));
    expect(tasks.markRunFailed(resumedRunId, 'Interrupted by server restart')).toBe(true);
    expect(tasks.getTask(nextTask.id)).toMatchObject({ status: 'failed', activeRunId: resumedRunId });
    expect(ops.listPendingApprovals()).toEqual([]);

    const rollback = await call('/v1/messages', { text: '检查回滚前清理待继续事项', mode: 'task' });
    const rollbackTask = (await rollback.json()).task;
    await vi.waitFor(() => expect(tasks.getTask(rollbackTask.id)?.status).toBe('waiting_continue'));
    expect((await call(`/v1/tasks/${rollbackTask.id}/reopen`, {})).status).toBe(409);
    expect((await call(`/v1/tasks/${rollbackTask.id}/cancel`, {})).status).toBe(200);
    expect(tasks.getTask(rollbackTask.id)?.status).toBe('cancelled');
    expect(ops.listPendingApprovals()).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it('enqueues urgent outbox on budget park and preserves origin channel on accept_partial', () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-budget-outbox-'));
  const tx = new TransactionManager(join(home, 'pegas.sqlite'));
  try {
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const alwaysOn = new AlwaysOnRepository(tx);
    const sse = new SseHub();
    const now = new Date().toISOString();
    const task = {
      id: 'task-tg-budget', projectId: null, title: 'Telegram budget task', intent: 'do work',
      clarifiedGoal: 'do work', workspaceMode: { kind: 'none' as const }, workerProfile: 'general',
      executionMode: 'standard' as const, executorId: 'mock', status: 'running' as const,
      mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], activeRunId: 'run-tg-1',
      createdAt: now, updatedAt: now,
    };
    tasks.insertTask(task);
    tasks.insertRun({
      id: 'run-tg-1', taskId: task.id, executorId: 'mock', executionMode: 'standard', status: 'running',
      pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
      executorSessionRef: null, contextSnapshotPath: null, summary: null, errorMessage: null,
      startedAt: now, finishedAt: null, createdAt: now,
    });
    tasks.insertTimelineEvent({
      id: 'ev-tg-origin', taskId: task.id, runId: null, sourceChannel: 'telegram', externalMessageId: '101',
      kind: 'user_message', content: 'do work', steerConsumedByRunId: null,
      metadata: { taskOrigin: true }, createdAt: now,
    });
    const budget = new WorkerStepBudget(2);
    budget.steps = 2;
    budget.recordObservation('read_file', 'checked files');

    parkWorkerAtToolBudget({ tasks, ops, sse, artifactsDir: join(home, 'artifacts'), alwaysOn }, task, 'run-tg-1', budget);
    const outboxAfterPark = alwaysOn.listPendingOutbox(10);
    expect(outboxAfterPark).toContainEqual(expect.objectContaining({
      kind: 'approval_request', priority: 'urgent', taskId: task.id, runId: 'run-tg-1',
    }));

    resolveBudgetContinuation({ ops, tasks, sse, alwaysOn, config: { maxDailyUsd: 100 } } as never, 'budget:run-tg-1', { action: 'accept_partial' });
    const deliveryEvent = tasks.listTimelineEvents(10, task.id).find((e) => e.kind === 'delivery_card');
    expect(deliveryEvent?.sourceChannel).toBe('telegram');
    expect(alwaysOn.listPendingOutbox(10)).toContainEqual(expect.objectContaining({
      kind: 'delivery_card', taskId: task.id, runId: 'run-tg-1',
    }));
  } finally {
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
});
