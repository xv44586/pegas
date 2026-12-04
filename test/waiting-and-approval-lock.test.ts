import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import {
  computeApprovalDigest,
  recordApprovalLock,
  verifyApprovalLock,
} from '../server/src/domain/approval-lock.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { runStage0Router } from '../server/src/domain/router.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AO-09 Unified /waiting Queue & SHA-256 Approval Parameter Lock', () => {
  it('computes canonical SHA-256 regardless of JSON key order and detects parameter drift', () => {
    const h1 = computeApprovalDigest({
      actionKind: 'shell_exec',
      summary: 'Run deploy',
      payloadPreview: JSON.stringify({ b: 2, a: 1 }),
    });
    const h2 = computeApprovalDigest({
      actionKind: 'shell_exec',
      summary: 'Run deploy',
      payloadPreview: JSON.stringify({ a: 1, b: 2 }),
    });
    const h3 = computeApprovalDigest({
      actionKind: 'shell_exec',
      summary: 'Run deploy',
      payloadPreview: JSON.stringify({ a: 1, b: 999 }),
    });

    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toHaveLength(64);
  });

  it('routes /waiting in Stage 0 and serves unified GET /v1/ops/waiting, cancel, and 409 drift guard', async () => {
    const stage0 = runStage0Router({ text: '/waiting' }, [], []);
    expect(stage0.handled).toBe(true);
    expect(stage0.decision).toMatchObject({ action: 'manage_meta', operation: 'list_waiting' });

    const home = mkdtempSync(join(tmpdir(), 'pegas-ao09-'));
    tempDirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'ao09-tok' });
    const tx = new TransactionManager(config.dbPath);
    const masker = new PrivacyMasker();
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, masker);
    const ops = new OpsRepository(tx);
    const alwaysOn = new AlwaysOnRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();
    executors.register(new MockExecutorAdapter());

    const { server } = createApiServer({ config, tx, projects, tasks, ops, alwaysOn, executors, sse });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: 'Bearer ao09-tok', 'content-type': 'application/json' };

    try {
      const now = new Date().toISOString();
      // 1. Seed a waiting_approval task + approval with SHA-256 lock
      tasks.insertTask({
        id: 'task-apr-1',
        projectId: null,
        title: 'Deploy service',
        intent: 'Deploy service',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'coding',
        executionMode: 'standard',
        executorId: 'mock',
        status: 'waiting_approval',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-apr-1',
        createdAt: now,
        updatedAt: now,
      });
      const approvalPayload = JSON.stringify({ command: 'pnpm deploy --env staging' });
      tasks.insertRun({
        id: 'run-apr-1',
        taskId: 'task-apr-1',
        executorId: 'mock',
        executionMode: 'standard',
        status: 'waiting_approval',
        parentRunId: null,
        triggerKind: 'initial',
        triggerInstruction: null,
        pgid: null,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: home,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: now,
        finishedAt: null,
        createdAt: now,
      });
      ops.createApproval({
        id: 'apr-lock-1',
        taskId: 'task-apr-1',
        runId: 'run-apr-1',
        actionKind: 'shell_exec',
        summary: 'Deploy to staging',
        payloadPreview: approvalPayload,
        status: 'pending',
        createdAt: now,
      });
      const lock = recordApprovalLock(ops, 'apr-lock-1', {
        actionKind: 'shell_exec',
        summary: 'Deploy to staging',
        payloadPreview: approvalPayload,
      });

      // Verify helper directly detects drift
      const driftCheck = verifyApprovalLock(
        ops,
        { id: 'apr-lock-1', actionKind: 'shell_exec', summary: 'Deploy to staging', payloadPreview: approvalPayload },
        { candidate: { payloadPreview: JSON.stringify({ command: 'pnpm deploy --env prod' }) } },
      );
      expect(driftCheck.ok).toBe(false);
      expect(driftCheck.reason).toContain('drifted');

      // 2. Seed a waiting_continue task
      tasks.insertTask({
        id: 'task-cont-1',
        projectId: null,
        title: 'Long refactor',
        intent: 'Long refactor',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'coding',
        executionMode: 'standard',
        executorId: 'mock',
        status: 'waiting_continue',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-cont-1',
        createdAt: now,
        updatedAt: now,
      });

      // 3. Seed an enabled schedule and pending outbox message
      const sched = ops.createSchedule({
        kind: 'follow_up',
        title: 'Check PR CI',
        cronOrRunAt: new Date(Date.now() + 3600_000).toISOString(),
        nextRunAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      const outbox = alwaysOn.enqueueOutbox({
        targetChannel: 'telegram',
        priority: 'normal',
        kind: 'delivery_card',
        taskId: 'task-apr-1',
        runId: 'run-apr-1',
        timelineEventId: null,
        dedupeKey: 'ao09-out-1',
        summaryText: 'Pending delivery notice',
        payload: { title: 'Notice', markdown: 'Pending delivery notice', actions: [] },
      });

      // GET /v1/ops/waiting aggregates all 4 categories
      const waitingRes = await fetch(`${base}/v1/ops/waiting`, { headers });
      expect(waitingRes.status).toBe(200);
      const waiting = (await waitingRes.json()) as {
        totalCount: number;
        approvals: Array<{ id: string; payloadDigest: string }>;
        continuations: Array<{ taskId: string }>;
        schedules: Array<{ id: string }>;
        outbox: Array<{ id: string }>;
      };
      expect(waiting.totalCount).toBe(4);
      expect(waiting.approvals[0]?.id).toBe('apr-lock-1');
      expect(waiting.approvals[0]?.payloadDigest).toBe(lock.sha256);
      expect(waiting.continuations[0]?.taskId).toBe('task-cont-1');
      expect(waiting.schedules.some((s) => s.id === sched.id)).toBe(true);
      expect(waiting.outbox.some((o) => o.id === outbox.id)).toBe(true);

      // POST /v1/messages with /waiting returns formatted summary
      const msgRes = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '/waiting' }),
      });
      expect(msgRes.status).toBe(200);
      const msgBody = (await msgRes.json()) as { reply?: string };
      expect(msgBody.reply).toContain('当前等待队列（共 4 项）');
      expect(msgBody.reply).toContain(lock.sha256.slice(0, 12));

      // POST /v1/approvals/:id/resolve with wrong expectedPayloadSha256 -> 409 approval_payload_drift
      const badResolve = await fetch(`${base}/v1/approvals/apr-lock-1/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved', expectedPayloadSha256: 'deadbeef' }),
      });
      expect(badResolve.status).toBe(409);

      // POST /v1/approvals/:id/resolve with exact lock SHA-256 -> 200
      const okResolve = await fetch(`${base}/v1/approvals/apr-lock-1/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved', expectedPayloadSha256: lock.sha256 }),
      });
      expect(okResolve.status).toBe(200);

      const cancelContinuation = (expectedRunId: string) => fetch(`${base}/v1/ops/waiting/cancel`, {
        method: 'POST', headers, body: JSON.stringify({ kind: 'continuation', id: 'task-cont-1', expectedRunId }),
      });
      expect((await cancelContinuation('older-run')).status).toBe(409);
      tasks.updateTaskStatus('task-cont-1', 'running', 'run-cont-2');
      expect((await cancelContinuation('run-cont-1')).status).toBe(409);
      expect(tasks.getTask('task-cont-1')).toMatchObject({ status: 'running', activeRunId: 'run-cont-2' });
      tasks.updateTaskStatus('task-cont-1', 'waiting_continue', 'run-cont-1');

      // Unified cancel for schedule, outbox, and continuation
      for (const item of [
        { kind: 'schedule', id: sched.id },
        { kind: 'outbox', id: outbox.id },
        { kind: 'continuation', id: 'task-cont-1' },
      ]) {
        const cancelRes = await fetch(`${base}/v1/ops/waiting/cancel`, {
          method: 'POST',
          headers,
          body: JSON.stringify(item),
        });
        expect(cancelRes.status).toBe(200);
      }

      const afterRes = await fetch(`${base}/v1/ops/waiting`, { headers });
      const after = (await afterRes.json()) as { totalCount: number };
      expect(after.totalCount).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
    }
  });
});
