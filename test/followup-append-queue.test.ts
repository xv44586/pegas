import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RouterDecisionSchema } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { normalizeRouterPayload } from '../server/src/domain/router-service.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition.');
}

describe('RT-08 follow-up append queue, unconsumed steer fallback, and override actions', () => {
  it('accepts append_running in RouterDecisionSchema and normalizes aliases', () => {
    const normalized = normalizeRouterPayload(
      { action: 'continue_task', taskId: 'task-1', subAction: 'append', instruction: '补上 P1/P2 再 review', confidence: 0.94 },
      '补上 P1/P2 再 review',
    );
    const parsed = RouterDecisionSchema.parse(normalized);
    expect(parsed.action).toBe('continue_task');
    if (parsed.action === 'continue_task') {
      expect(parsed.subAction).toBe('append_running');
    }
  });

  it('queues append follow-up during an active run and auto-starts Round 2 on completion', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-rt08-append-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'rt08-token' });
    const tx = new TransactionManager(config.dbPath);
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const alwaysOn = new AlwaysOnRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();

    const releaseRun1 = Promise.withResolvers<void>();
    const releaseRun2 = Promise.withResolvers<void>();
    const startedGoals: string[] = [];
    let callIdx = 0;

    executors.register({
      id: 'mock',
      async healthCheck() { return { ok: true }; },
      async startRun(req) {
        const idx = callIdx++;
        startedGoals.push(req.context.taskPrompt);
        return {
          pgid: null,
          async *events() {
            if (idx === 0) {
              await releaseRun1.promise;
              yield { type: 'completed', summary: '第一轮 Code Review 完成：发现 1 处 P2。' };
            } else {
              await releaseRun2.promise;
              yield { type: 'completed', summary: '第二轮已修复 P2 并复核通过。' };
            }
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {},
        };
      },
    });

    const runManager = new RunManager(
      config, projects, tasks, ops, executors, sse,
      undefined, undefined, undefined, undefined, undefined, undefined, alwaysOn,
    );
    const { server } = createApiServer({ config, projects, tasks, ops, executors, sse, runManager });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const headers = { authorization: 'Bearer rt08-token', 'content-type': 'application/json' };

    try {
      const now = new Date().toISOString();
      const task = {
        id: 'task-rt08-1',
        projectId: null,
        title: '排查图片输入',
        intent: '做一次 code review',
        clarifiedGoal: '做一次 code review',
        workspaceMode: { kind: 'none' as const },
        workerProfile: 'coding',
        executionMode: 'standard' as const,
        executorId: 'mock',
        status: 'running' as const,
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-r1',
        createdAt: now,
        updatedAt: now,
      };
      tasks.insertTask(task);
      await runManager.startRun(task, 'run-r1');
      await waitUntil(() => tasks.listRunsByTask(task.id).length === 1);

      // User sends an append follow-up while Round 1 is still running.
      const res = await fetch(`http://127.0.0.1:${port}/v1/tasks/${task.id}/steer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ instruction: '把 P1/P2 漏洞补上再做一次 code review', mode: 'append' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; mode: string; queued: boolean; eventId: string };
      expect(body.queued).toBe(true);
      expect(tasks.listPendingFollowUps(task.id)).toHaveLength(1);
      // Round 1 must still be running, not interrupted.
      expect(tasks.getTask(task.id)?.activeRunId).toBe('run-r1');

      // Release Round 1 -> RunManager should automatically launch Round 2 with the queued instruction!
      releaseRun1.resolve();
      await waitUntil(() => tasks.listRunsByTask(task.id).length === 2);

      const runs = tasks.listRunsByTask(task.id);
      const round2 = runs.find((r) => r.id !== 'run-r1')!;
      expect(round2.parentRunId).toBe('run-r1');
      expect(round2.triggerKind).toBe('rework_child');
      expect(round2.triggerInstruction).toContain('把 P1/P2 漏洞补上再做一次 code review');

      const queuedEv = tasks.getTimelineEventById(body.eventId)!;
      expect(queuedEv.steerConsumedByRunId).toBe(round2.id);
      expect(queuedEv.metadata.followUpStatus).toBe('consumed_by_next_run');
      expect(tasks.listPendingFollowUps(task.id)).toHaveLength(0);

      releaseRun2.resolve();
      await waitUntil(() => tasks.getTask(task.id)?.status === 'completed' && tasks.listTimelineEvents(20, task.id).filter((e) => e.kind === 'delivery_card').length === 2);
      expect(startedGoals).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('supports cancelling a queued follow-up and superseding immediately via /followups/:eventId', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-rt08-override-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'rt08-token' });
    const tx = new TransactionManager(config.dbPath);
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const alwaysOn = new AlwaysOnRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();

    const releaseRun1 = Promise.withResolvers<void>();
    const releaseRun2 = Promise.withResolvers<void>();
    let cancelledRun1 = false;
    let callIdx = 0;

    executors.register({
      id: 'mock',
      async healthCheck() { return { ok: true }; },
      async startRun() {
        const idx = callIdx++;
        return {
          pgid: null,
          async *events() {
            if (idx === 0) {
              await releaseRun1.promise;
              if (!cancelledRun1) yield { type: 'completed', summary: 'Run 1 done' };
            } else {
              await releaseRun2.promise;
              yield { type: 'completed', summary: 'Run 2 superseded done' };
            }
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {
            if (idx === 0) {
              cancelledRun1 = true;
              releaseRun1.resolve();
            }
          },
        };
      },
    });

    const runManager = new RunManager(
      config, projects, tasks, ops, executors, sse,
      undefined, undefined, undefined, undefined, undefined, undefined, alwaysOn,
    );
    const { server } = createApiServer({ config, projects, tasks, ops, executors, sse, runManager });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const headers = { authorization: 'Bearer rt08-token', 'content-type': 'application/json' };

    try {
      const now = new Date().toISOString();
      const task = {
        id: 'task-rt08-2',
        projectId: null,
        title: '防休眠小工具',
        intent: '初始方案',
        clarifiedGoal: '初始方案',
        workspaceMode: { kind: 'none' as const },
        workerProfile: 'coding',
        executionMode: 'standard' as const,
        executorId: 'mock',
        status: 'running' as const,
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-o1',
        createdAt: now,
        updatedAt: now,
      };
      tasks.insertTask(task);
      await runManager.startRun(task, 'run-o1');
      await waitUntil(() => tasks.listRunsByTask(task.id).length === 1);

      // Enqueue two follow-ups: cancel the first, supersede immediately with the second.
      const q1 = (await (await fetch(`http://127.0.0.1:${port}/v1/tasks/${task.id}/steer`, {
        method: 'POST', headers, body: JSON.stringify({ instruction: '先别做这个', mode: 'append' }),
      })).json()) as { eventId: string };
      const q2 = (await (await fetch(`http://127.0.0.1:${port}/v1/tasks/${task.id}/steer`, {
        method: 'POST', headers, body: JSON.stringify({ instruction: '改成菜单栏极简版', mode: 'append' }),
      })).json()) as { eventId: string };

      const cancelRes = await fetch(`http://127.0.0.1:${port}/v1/tasks/${task.id}/followups/${q1.eventId}`, {
        method: 'POST', headers, body: JSON.stringify({ action: 'cancel' }),
      });
      expect(cancelRes.status).toBe(200);
      expect(tasks.getTimelineEventById(q1.eventId)?.metadata.followUpStatus).toBe('cancelled');

      const supersedeRes = await fetch(`http://127.0.0.1:${port}/v1/tasks/${task.id}/followups/${q2.eventId}`, {
        method: 'POST', headers, body: JSON.stringify({ action: 'supersede_now' }),
      });
      expect(supersedeRes.status).toBe(200);
      const supBody = (await supersedeRes.json()) as { ok: boolean; runId: string };
      expect(supBody.runId).toBeTruthy();
      expect(cancelledRun1).toBe(true);

      await waitUntil(() => tasks.listRunsByTask(task.id).length === 2);
      expect(tasks.getTimelineEventById(q2.eventId)?.steerConsumedByRunId).toBe(supBody.runId);

      releaseRun2.resolve();
      await waitUntil(() => tasks.getTask(task.id)?.status === 'completed');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
