import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { recordApprovalLock } from '../server/src/domain/approval-lock.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { drainQueuedFollowUps } from '../server/src/executor/run-followups.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }

});

function setupLiveServer({ holdContinuations = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-v27-e2e-'));
  tempDirs.push(dir);
  const cfg = loadConfig({ ...process.env, PEGAS_HOME: dir, PEGAS_API_TOKEN: 'e2e-token' });
  const tx = new TransactionManager(cfg.dbPath);
  const masker = new PrivacyMasker();
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, masker);
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  executors.register(new MockExecutorAdapter());
  const runManager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config: cfg, executors },
    control: { sse },
  });
  if (holdContinuations) {
    const startRun = runManager.startRun.bind(runManager);
    vi.spyOn(runManager, 'startRun').mockImplementation((...args) => (
      args[5]?.triggerKind === 'resume_child' ? Promise.resolve() : startRun(...args)
    ));
  }
  const { server } = createApiServer({ config: cfg, tx, projects, tasks, ops, executors, sse, runManager });
  return { tx, tasks, ops, sse, server };
}

describe('V2.7 Real SQLite + HTTP Server E2E Verification', () => {
  it('enforces payloadDigest TOCTOU, persists atomic queued resume_child payload, guards /steer, paginates /events, and keeps archive orthogonal', async () => {
    const { tx, tasks, ops, server } = setupLiveServer({ holdContinuations: true });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: 'Bearer e2e-token', 'content-type': 'application/json' };

    try {
      const now = new Date().toISOString();
      tasks.insertTask({
        id: 'task-e2e',
        projectId: null,
        title: 'E2E Task',
        intent: 'Verify v2.7 invariants',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'general',
        executionMode: 'standard',
        executorId: 'builtin',
        status: 'waiting_approval',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-init',
        createdAt: now,
        updatedAt: now,
      });
      tasks.insertRun({
        id: 'run-init',
        taskId: 'task-e2e',
        turnId: null,
        executorId: 'builtin',
        executionMode: 'standard',
        status: 'waiting_approval',
        pgid: null,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: now,
        finishedAt: null,
        createdAt: now,
      });

      const apprInput = { actionKind: 'destructive_fs', summary: 'Delete dist/', payloadPreview: 'rm -rf dist' };
      ops.createApproval({ id: 'appr-e2e', taskId: 'task-e2e', runId: 'run-init', ...apprInput, status: 'pending', createdAt: now });
      recordApprovalLock(ops, 'appr-e2e', apprInput);

      // 1. Orthogonal archive: task stays waiting_approval and approval remains in GET /v1/approvals
      const archRes = await fetch(`${base}/v1/tasks/task-e2e/archive`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ archived: true }),
      });
      expect(archRes.status).toBe(200);
      const archBody = (await archRes.json()) as { task: { status: string; uiArchivedAt: string | null } };
      expect(archBody.task.status).toBe('waiting_approval');
      expect(archBody.task.uiArchivedAt).toBeTruthy();

      const listAppr = await fetch(`${base}/v1/approvals`, { headers });
      const { approvals } = (await listAppr.json()) as { approvals: Array<{ id: string; payloadDigest?: string }> };
      expect(approvals).toHaveLength(1);
      expect(approvals[0]!.payloadDigest).toBeTruthy();

      // A migration request from an older tab must respect a server-side restore.
      for (const body of [{ archived: false }, { archived: true, legacyMigration: true }]) {
        const response = await fetch(`${base}/v1/tasks/task-e2e/archive`, {
          method: 'POST', headers, body: JSON.stringify(body),
        });
        expect(await response.json()).toMatchObject({ task: { uiArchivedAt: null } });
      }
      tasks.updateTaskStatus('task-e2e', 'waiting_approval', 'different-run');
      for (const decision of ['approved', 'rejected']) {
        const response = await fetch(`${base}/v1/approvals/appr-e2e/resolve`, {
          method: 'POST', headers, body: JSON.stringify({ decision, expectedPayloadDigest: approvals[0]!.payloadDigest }),
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: 'approval_run_changed' });
        expect(tasks.getTask('task-e2e')?.activeRunId).toBe('different-run');
      }
      const cancelled = await fetch(`${base}/v1/ops/waiting/cancel`, {
        method: 'POST', headers, body: JSON.stringify({ kind: 'approval', id: 'appr-e2e' }),
      });
      expect(cancelled.status).toBe(409);
      expect(tasks.getTask('task-e2e')?.activeRunId).toBe('different-run');
      const currentApprovals = await fetch(`${base}/v1/approvals`, { headers });
      expect(await currentApprovals.json()).toMatchObject({ approvals: [] });
      tasks.updateTaskStatus('task-e2e', 'waiting_approval', 'run-init');

      // 2. Stale /steer rejected while waiting_approval
      const staleSteer = await fetch(`${base}/v1/tasks/task-e2e/steer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ instruction: 'bypass', expectedRunId: 'run-init' }),
      });
      expect(staleSteer.status).toBe(409);

      // 3. Mismatched expectedPayloadDigest rejected with 409 approval_payload_drift
      const driftRes = await fetch(`${base}/v1/approvals/appr-e2e/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved', expectedPayloadDigest: 'bad-digest' }),
      });
      expect(driftRes.status).toBe(409);
      const driftBody = (await driftRes.json()) as { error?: string };
      expect(driftBody.error).toBe('approval_payload_drift');

      // 4. Matching expectedPayloadDigest succeeds & atomically creates queued resume_child Run + kv resume payload
      const okRes = await fetch(`${base}/v1/approvals/appr-e2e/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved', expectedPayloadDigest: approvals[0]!.payloadDigest }),
      });
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as { resumedRunId: string | null };
      expect(okBody.resumedRunId).toBeTruthy();
      const resumedPayload = ops.getKv<{ kind?: string; resumeNote?: string }>(`resume.payload.${okBody.resumedRunId}`);
      expect(resumedPayload?.kind).toBe('approval');
      expect(resumedPayload?.resumeNote).toContain('审批已通过');

      // 5. /steer with stale expectedRunId -> 409 run_changed
      tasks.updateTaskStatus('task-e2e', 'running', okBody.resumedRunId);
      const mismatchRun = await fetch(`${base}/v1/tasks/task-e2e/steer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ instruction: 'hi', expectedRunId: 'run-init' }),
      });
      expect(mismatchRun.status).toBe(409);

      // 6. Paginated GET /v1/tasks/:id/events across >100 events
      for (let i = 0; i < 110; i += 1) {
        tasks.insertTimelineEvent({
          id: `ev-${String(i).padStart(3, '0')}`,
          taskId: 'task-e2e',
          runId: 'run-init',
          sourceChannel: 'web',
          externalMessageId: null,
          kind: 'user_message',
          content: `msg-${i}`,
          steerConsumedByRunId: null,
          metadata: {},
          createdAt: new Date(Date.UTC(2026, 11, 1, 10, 0, i)).toISOString(),
        });
      }
      const p1 = await fetch(`${base}/v1/tasks/task-e2e`, { headers });
      const d1 = (await p1.json()) as { events: unknown[]; hasMoreEvents: boolean; oldestEventAt: string; oldestEventId: string };
      expect(d1.events).toHaveLength(100);
      expect(d1.hasMoreEvents).toBe(true);

      const p2 = await fetch(
        `${base}/v1/tasks/task-e2e/events?limit=100&before=${encodeURIComponent(d1.oldestEventAt)}&beforeId=${encodeURIComponent(d1.oldestEventId)}`,
        { headers },
      );
      const d2 = (await p2.json()) as { events: unknown[]; hasMore: boolean };
      expect(d2.events).toHaveLength(10);
      expect(d2.hasMore).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      tx.close();
    }
  });

  it('P1-2 & P1-1 & P2-1 adversarial: concurrent reopen CAS allows strictly 1 winner, budget continuation persists maxToolSteps=1, and drainQueuedFollowUps forwards attachments', async () => {
    const { tx, tasks, ops, sse, server } = setupLiveServer({ holdContinuations: true });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: 'Bearer e2e-token', 'content-type': 'application/json' };

    try {
      const now = new Date().toISOString();
      // A. Concurrent reopen CAS test
      tasks.insertTask({
        id: 'task-cas',
        projectId: null,
        title: 'CAS Test',
        intent: 'Test concurrent reopen',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'general',
        executionMode: 'standard',
        executorId: 'builtin',
        status: 'failed',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-fail-1',
        createdAt: now,
        updatedAt: now,
      });

      const [rA, rB] = await Promise.all([
        fetch(`${base}/v1/tasks/task-cas/reopen`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ expectedFailedRunId: 'run-fail-1' }),
        }),
        fetch(`${base}/v1/tasks/task-cas/reopen`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ expectedFailedRunId: 'run-fail-1' }),
        }),
      ]);
      const statuses = [rA.status, rB.status].sort();
      expect(statuses).toEqual([200, 409]);

      // B. Budget continuation persists maxToolSteps=1 + resumeFromRunId for restart recovery
      tasks.insertTask({
        id: 'task-budget',
        projectId: null,
        title: 'Budget Test',
        intent: 'Verify budget resume payload',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'general',
        executionMode: 'standard',
        executorId: 'builtin',
        status: 'waiting_continue',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-b1',
        createdAt: now,
        updatedAt: now,
      });
      tasks.insertRun({
        id: 'run-b1',
        taskId: 'task-budget',
        executorId: 'builtin',
        executionMode: 'standard',
        status: 'waiting_approval',
        pgid: null,
        leaseExpiresAt: null,
        branchName: 'pegas/task-budget',
        worktreePath: null,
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
        id: 'budget:run-b1',
        taskId: 'task-budget',
        runId: 'run-b1',
        actionKind: 'budget_override',
        summary: 'Tool limit',
        payloadPreview: JSON.stringify({
          budgetPause: {
            workerReported: true,
            steps: 200,
            limit: 200,
            progress: { completed: ['step 1'], remaining: ['step 2'] },
          },
        }),
        status: 'pending',
        createdAt: now,
      });

      const bRes = await fetch(`${base}/v1/approvals/budget:run-b1/budget`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'extend', steps: 1 }),
      });
      expect(bRes.status).toBe(200);
      const bBody = (await bRes.json()) as { resumedRunId: string };
      const savedBudget = ops.getKv<{ kind?: string; maxToolSteps?: number; resumeFromRunId?: string }>(
        `resume.payload.${bBody.resumedRunId}`,
      );
      expect(savedBudget?.kind).toBe('budget');
      expect(savedBudget?.maxToolSteps).toBe(1);
      expect(savedBudget?.resumeFromRunId).toBe('run-b1');

      // C. drainQueuedFollowUps forwards attachments to Round 2 startRun
      tasks.insertTask({
        id: 'task-att',
        projectId: null,
        title: 'Attachment Queue Test',
        intent: 'Verify queued attachments',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'general',
        executionMode: 'standard',
        executorId: 'builtin',
        status: 'completed',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-att-1',
        createdAt: now,
        updatedAt: now,
      });
      tasks.insertRun({
        id: 'run-att-1',
        taskId: 'task-att',
        executorId: 'builtin',
        executionMode: 'standard',
        status: 'succeeded',
        pgid: null,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: 'Round 1 done',
        errorMessage: null,
        startedAt: now,
        finishedAt: now,
        createdAt: now,
      });
      tasks.insertTimelineEvent({
        id: 'ev-att-q',
        taskId: 'task-att',
        runId: null,
        sourceChannel: 'web',
        externalMessageId: null,
        kind: 'user_message',
        content: 'Check this file',
        steerConsumedByRunId: null,
        metadata: {
          routedTo: 'continue_task',
          followUpMode: 'append',
          followUpStatus: 'queued',
          followUpInstruction: 'Check this file',
          attachments: [{ id: 'att-1', originalName: 'spec.txt', mimeType: 'text/plain', sizeBytes: 12, path: '/tmp/spec.txt' }],
        },
        createdAt: now,
      });
      const capturedAttachments: Array<unknown> = [];
      drainQueuedFollowUps(
        {
          tasks,
          ops,
          sse,
          cancelTask: async () => undefined,
          startRun: async (_t, _rid, _instr, attachments) => {
            if (attachments) capturedAttachments.push(...attachments);
          },
        },
        'task-att',
        'run-att-1',
      );
      expect(capturedAttachments).toHaveLength(1);
      expect((capturedAttachments[0] as { originalName?: string }).originalName).toBe('spec.txt');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      tx.close();
    }
  });

  it('v2.7.3: supersede on queued run marks old queued run superseded (no cancelled flash), approval inherits worktreePath, and cancelled followup supersede_now returns 409', async () => {
    const { tx, tasks, ops, sse, server } = setupLiveServer();
    const emittedStatuses: string[] = [];
    const origBroadcast = sse.broadcast.bind(sse);
    sse.broadcast = (msg) => {
      if (msg.type === 'task_updated' && msg.taskId === 'task-q-sup' && msg.status) {
        emittedStatuses.push(msg.status);
      }
      origBroadcast(msg);
    };
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: 'Bearer e2e-token', 'content-type': 'application/json' };

    try {
      const now = new Date().toISOString();
      // 1. Queued task reopen marks old queued run superseded and keeps task status running
      tasks.insertTask({
        id: 'task-q-sup',
        projectId: null,
        title: 'Queued Supersede',
        intent: 'Test queued supersede',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'general',
        executionMode: 'standard',
        executorId: 'builtin',
        status: 'queued',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-q-old',
        createdAt: now,
        updatedAt: now,
      });
      tasks.insertRun({
        id: 'run-q-old',
        taskId: 'task-q-sup',
        executorId: 'builtin',
        executionMode: 'standard',
        status: 'queued',
        pgid: null,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: null,
        finishedAt: null,
        createdAt: now,
      });
      const supRes = await fetch(`${base}/v1/tasks/task-q-sup/reopen`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expectedRunId: 'run-q-old', instruction: 'Rerun now' }),
      });
      expect(supRes.status).toBe(200);
      const oldRun = tasks.listRunsByTask('task-q-sup').find((r) => r.id === 'run-q-old');
      expect(oldRun?.status).toBe('superseded');
      expect(emittedStatuses).not.toContain('cancelled');
      expect(emittedStatuses[0]).toBe('running');

      // 2. Cancelled follow-up supersede_now returns 409 followup_already_handled
      tasks.insertTimelineEvent({
        id: 'ev-cancelled-fu',
        taskId: 'task-q-sup',
        runId: null,
        sourceChannel: 'web',
        externalMessageId: null,
        kind: 'user_message',
        content: 'Old followup',
        steerConsumedByRunId: null,
        metadata: { followUpMode: 'append', followUpStatus: 'cancelled' },
        createdAt: now,
      });
      const fuRes = await fetch(`${base}/v1/tasks/task-q-sup/followups/ev-cancelled-fu`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'supersede_now' }),
      });
      expect(fuRes.status).toBe(409);

      // 3. Approval resolve inherits parentRun branchName & worktreePath
      tasks.insertTask({
        id: 'task-wt-appr',
        projectId: null,
        title: 'Worktree Approval',
        intent: 'Inherit worktree',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'general',
        executionMode: 'standard',
        executorId: 'builtin',
        status: 'waiting_approval',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-wt-1',
        createdAt: now,
        updatedAt: now,
      });
      tasks.insertRun({
        id: 'run-wt-1',
        taskId: 'task-wt-appr',
        executorId: 'builtin',
        executionMode: 'standard',
        status: 'waiting_approval',
        pgid: null,
        leaseExpiresAt: null,
        branchName: 'pegas/wt-branch',
        worktreePath: '/tmp/wt-inherited',
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: now,
        finishedAt: null,
        createdAt: now,
      });
      const appr = { actionKind: 'destructive_fs', summary: 'Clean', payloadPreview: 'rm -rf x' };
      ops.createApproval({ id: 'appr-wt-1', taskId: 'task-wt-appr', runId: 'run-wt-1', ...appr, status: 'pending', createdAt: now });
      recordApprovalLock(ops, 'appr-wt-1', appr);
      const listRes = await fetch(`${base}/v1/approvals`, { headers });
      const { approvals } = (await listRes.json()) as { approvals: Array<{ id: string; payloadDigest?: string }> };
      const wtTarget = approvals.find((a) => a.id === 'appr-wt-1');
      const apprRes = await fetch(`${base}/v1/approvals/appr-wt-1/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved', expectedPayloadDigest: wtTarget?.payloadDigest }),
      });
      expect(apprRes.status).toBe(200);
      const apprBody = (await apprRes.json()) as { resumedRunId: string };
      const childRun = tasks.listRunsByTask('task-wt-appr').find((r) => r.id === apprBody.resumedRunId);
      expect(childRun?.branchName).toBe('pegas/wt-branch');
      expect(childRun?.worktreePath).toBe('/tmp/wt-inherited');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      tx.close();
    }
  });
});
