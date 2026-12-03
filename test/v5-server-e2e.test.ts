import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { recordApprovalLock } from '../server/src/domain/approval-lock.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { BuiltinAgentAdapter } from '../server/src/executor/adapters/builtin-agent-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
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

function setupLiveServer() {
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
  executors.register(new BuiltinAgentAdapter());
  const runManager = new RunManager(cfg, projects, tasks, ops, executors, sse);
  const { server } = createApiServer({ config: cfg, tx, projects, tasks, ops, executors, sse, runManager });
  return { tx, tasks, ops, server };
}

describe('V2.7 Real SQLite + HTTP Server E2E Verification', () => {
  it('enforces payloadDigest TOCTOU, persists atomic queued resume_child payload, guards /steer, paginates /events, and keeps archive orthogonal', async () => {
    const { tx, tasks, ops, server } = setupLiveServer();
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
        turnId: null, // Simulate pre-v2.7 row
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
      const resumedPayload = ops.getKv<{ resumeNote?: string }>(`resume.payload.${okBody.resumedRunId}`);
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
});
