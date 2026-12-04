import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { recordApprovalLock, verifyApprovalLock } from '../server/src/domain/approval-lock.js';
import { DeskRunner } from '../server/src/domain/desk-runner.js';
import { DeskWatcher } from '../server/src/domain/desk-watcher.js';
import { RoleProfileLoader } from '../server/src/domain/profile-loader.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { DeskRepository } from '../server/src/storage/repositories/desk-repo.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeProject(id: string, name: string, dir: string): Project {
  const now = new Date().toISOString();
  return {
    id,
    name,
    description: `${name} description`,
    workspacePaths: [dir],
    worktreeBootstrapCmd: null,
    defaultExecutor: 'mock',
    mergePolicy: 'manual',
    allowedConnectionIds: [],
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  const now = new Date().toISOString();
  return {
    projectId: null,
    title: overrides.id,
    intent: overrides.id,
    clarifiedGoal: null,
    workspaceMode: { kind: 'none' },
    workerProfile: 'coding',
    executionMode: 'standard',
    executorId: 'mock',
    status: 'waiting_approval',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: `run-${overrides.id}`,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function seedRun(tasks: TaskRepository, id: string, taskId: string, worktreePath: string, now: string): void {
  tasks.insertRun({
    id,
    taskId,
    executorId: 'mock',
    executionMode: 'standard',
    status: 'waiting_approval',
    parentRunId: null,
    triggerKind: 'initial',
    triggerInstruction: null,
    pgid: null,
    leaseExpiresAt: null,
    branchName: null,
    worktreePath,
    worktreeCleanedAt: null,
    executorSessionRef: null,
    contextSnapshotPath: null,
    summary: null,
    errorMessage: null,
    startedAt: now,
    finishedAt: null,
    createdAt: now,
  });
}

function unixRequest(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  secret: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: {
          'x-pegas-cap': secret,
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          resolve({ status: res.statusCode ?? 0, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('P0 Security Invariants — Approval Lock, Atomic ConsumedByRunId & LocalBridge Isolation', () => {
  it('fails closed in verifyApprovalLock when lock record is missing, and persists consumedByRunId + rejection atomically', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-p0-appr-'));
    tempDirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'p0-tok', PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const masker = new PrivacyMasker();
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, masker);
    const ops = new OpsRepository(tx);
    const deskRepo = new DeskRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();
    executors.register(new MockExecutorAdapter());
    const runManager = new RunManager(config, projects, tasks, ops, executors, sse);

    const { server } = createApiServer({ config, tx, projects, tasks, ops, deskRepo, executors, runManager, sse });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: 'Bearer p0-tok', 'content-type': 'application/json' };

    try {
      const now = new Date().toISOString();

      // 1. Direct unit check: verifyApprovalLock is Fail-Closed when lock record is missing
      const unlockedCheck = verifyApprovalLock(ops, {
        id: 'apr-missing-lock',
        actionKind: 'shell_exec',
        summary: 'Run migration',
        payloadPreview: '{"cmd":"db migrate"}',
      });
      expect(unlockedCheck.ok).toBe(false);
      expect(unlockedCheck.expectedDigest).toBeNull();
      expect(unlockedCheck.reason).toBe('missing_approval_lock');

      // 2. Malformed URL encoding in approvalId -> 400
      const badEncoded = await fetch(`${base}/v1/approvals/%E0%A4%A/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(badEncoded.status).toBe(400);

      // 3. Approval without recorded lock -> 409 approval_payload_drift
      tasks.insertTask(makeTask({ id: 'task-unlocked', activeRunId: 'run-unlocked' }));
      seedRun(tasks, 'run-unlocked', 'task-unlocked', home, now);
      ops.createApproval({
        id: 'apr-no-lock',
        taskId: 'task-unlocked',
        runId: 'run-unlocked',
        actionKind: 'shell_exec',
        summary: 'Deploy without lock',
        payloadPreview: '{"cmd":"deploy"}',
        status: 'pending',
        createdAt: now,
      });
      const noLockRes = await fetch(`${base}/v1/approvals/apr-no-lock/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(noLockRes.status).toBe(409);
      expect(await noLockRes.json()).toMatchObject({ error: 'approval_lock_missing' });
      const listed = await fetch(`${base}/v1/approvals`, { headers });
      const { approvals } = (await listed.json()) as { approvals: Array<{ id: string; payloadDigest?: string; approvalLockMissing?: boolean }> };
      expect(approvals.find((a) => a.id === 'apr-no-lock')).toMatchObject({ approvalLockMissing: true });
      expect(approvals.find((a) => a.id === 'apr-no-lock')?.payloadDigest).toBeUndefined();


      // 3b. Spoofed "[书桌:" summary prefix without recorded lock must ALSO be rejected with 409 (no allowUnlocked bypass)
      tasks.insertTask(makeTask({ id: 'task-spoof-desk', activeRunId: 'run-spoof-desk' }));
      seedRun(tasks, 'run-spoof-desk', 'task-spoof-desk', home, now);
      ops.createApproval({
        id: 'apr-spoof-desk',
        taskId: 'task-spoof-desk',
        runId: 'run-spoof-desk',
        actionKind: 'shell_exec',
        summary: '[书桌:伪造书桌] rm -rf /tmp/spoof',
        payloadPreview: '{"cmd":"rm -rf /tmp/spoof"}',
        status: 'pending',
        createdAt: now,
      });
      const spoofRes = await fetch(`${base}/v1/approvals/apr-spoof-desk/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(spoofRes.status).toBe(409);
      const spoofRow = tx.db.prepare('SELECT status FROM approvals WHERE id = ?').get('apr-spoof-desk') as { status: string };
      expect(spoofRow.status).toBe('pending');

      // 4. Approval with lock -> atomic write of resumedRunId into approvals.consumed_by_run_id
      tasks.insertTask(makeTask({ id: 'task-locked', activeRunId: 'run-locked-1' }));
      seedRun(tasks, 'run-locked-1', 'task-locked', home, now);
      const lockedPayload = JSON.stringify({ command: 'pnpm release' });
      ops.createApproval({
        id: 'apr-locked-1',
        taskId: 'task-locked',
        runId: 'run-locked-1',
        actionKind: 'shell_exec',
        summary: 'Release package',
        payloadPreview: lockedPayload,
        status: 'pending',
        createdAt: now,
      });
      const lock = recordApprovalLock(ops, 'apr-locked-1', {
        actionKind: 'shell_exec',
        summary: 'Release package',
        payloadPreview: lockedPayload,
      });

      const okRes = await fetch(`${base}/v1/approvals/apr-locked-1/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved', note: 'ship it', expectedPayloadSha256: lock.sha256 }),
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as {
        approval: { id: string; status: string; consumedByRunId: string | null };
        resumedRunId: string | null;
      };
      expect(okJson.resumedRunId).toMatch(/^run-/);
      expect(okJson.approval.status).toBe('approved');
      expect(okJson.approval.consumedByRunId).toBe(okJson.resumedRunId);

      const dbRow = tx.db
        .prepare('SELECT status, consumed_by_run_id FROM approvals WHERE id = ?')
        .get('apr-locked-1') as { status: string; consumed_by_run_id: string | null };
      expect(dbRow.status).toBe('approved');
      expect(dbRow.consumed_by_run_id).toBe(okJson.resumedRunId);
      expect(tasks.listRunsByTask('task-locked').some((r) => r.id === okJson.resumedRunId)).toBe(true);

      // 5. Approval rejection atomically updates approval + task -> cancelled
      tasks.insertTask(makeTask({ id: 'task-reject', activeRunId: 'run-reject-1' }));
      seedRun(tasks, 'run-reject-1', 'task-reject', home, now);
      ops.createApproval({
        id: 'apr-reject-1',
        taskId: 'task-reject',
        runId: 'run-reject-1',
        actionKind: 'shell_exec',
        summary: 'Dangerous delete',
        payloadPreview: 'rm -rf /tmp/foo',
        status: 'pending',
        createdAt: now,
      });
      const rejRes = await fetch(`${base}/v1/approvals/apr-reject-1/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'rejected', note: 'too risky' }),
      });
      expect(rejRes.status).toBe(200);
      expect(tasks.getTask('task-reject')?.status).toBe('cancelled');
      const rejRow = tx.db.prepare('SELECT status, consumed_by_run_id FROM approvals WHERE id = ?').get('apr-reject-1') as {
        status: string;
        consumed_by_run_id: string | null;
      };
      expect(rejRow.status).toBe('rejected');
      expect(rejRow.consumed_by_run_id).toBeNull();

      // 6. /v1/ops/waiting/cancel atomically rejects approval and cancels task
      tasks.insertTask(makeTask({ id: 'task-wait-cancel', activeRunId: 'run-wait-cancel' }));
      seedRun(tasks, 'run-wait-cancel', 'task-wait-cancel', home, now);
      ops.createApproval({
        id: 'apr-wait-cancel',
        taskId: 'task-wait-cancel',
        runId: 'run-wait-cancel',
        actionKind: 'shell_exec',
        summary: 'Cancel from waiting',
        payloadPreview: 'echo test',
        status: 'pending',
        createdAt: now,
      });
      const waitCancelRes = await fetch(`${base}/v1/ops/waiting/cancel`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'approval', id: 'apr-wait-cancel' }),
      });
      expect(waitCancelRes.status).toBe(200);
      expect(tasks.getTask('task-wait-cancel')?.status).toBe('cancelled');
      const waitCancelRow = tx.db.prepare('SELECT status FROM approvals WHERE id = ?').get('apr-wait-cancel') as { status: string };
      expect(waitCancelRow.status).toBe('rejected');

      // Allow background mock run to finish cleanly before closing DB
      await new Promise((r) => setTimeout(r, 120));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
    }
  });

  it('preserves a Desk approval rejection while the patrol Worker is still exiting', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-desk-approval-race-'));
    tempDirs.push(home);
    const dir = join(home, 'desk');
    mkdirSync(dir);
    writeFileSync(join(dir, 'DESK.md'), 'Review the sample files.');
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'desk-race-fixture' });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const projects = new ProjectRepository(tx);
    const ops = new OpsRepository(tx);
    const deskRepo = new DeskRepository(tx);
    const alwaysOn = new AlwaysOnRepository(tx);
    const sse = new SseHub();
    const registry = new ExecutorRegistry();
    const stopping = Promise.withResolvers<void>();
    const stop = Promise.withResolvers<void>();
    registry.register({
      id: 'mock', healthCheck: async () => ({ ok: true }),
      startRun: async () => ({
        pgid: process.pid,
        async *events() {
          yield { type: 'approval_needed', approvalId: 'apr-desk-race', actionKind: 'shell_exec', summary: 'Read local fixture', payloadPreview: 'Read sample report' };
        },
        async steer() {},
        async resolveApproval() {},
        async cancel() { stopping.resolve(); await stop.promise; },
      }),
    });
    const desk = deskRepo.createDesk({ name: 'Fixture Desk', dir_path: dir, role_id: 'general', approval_policy: 'ask_human', dispatch_mode: 'auto', enabled: true });
    const runner = new DeskRunner(config, deskRepo, tasks, registry, new RoleProfileLoader(home), sse, alwaysOn, undefined, 5000, ops);
    const watcher = new DeskWatcher(deskRepo, async (event) => { await runner.runPatrol(event); });
    const { server } = createApiServer({ config, tx, projects, tasks, ops, deskRepo, executors: registry, sse });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const patrol = watcher.scanDesk(desk);
    try {
      await Promise.race([stopping.promise, patrol.then(() => { throw new Error('Desk never reached the stop barrier.'); })]);
      const approval = ops.listPendingApprovals().find((a) => a.id === 'apr-desk-race');
      expect(approval).toBeDefined();
      expect(deskRepo.listSnapshots(desk.id)).toEqual([
        expect.objectContaining({ last_run_id: approval?.runId, progress: 'waiting_approval' }),
      ]);
      const result = await fetch(`${base}/v1/ops/waiting/cancel`, {
        method: 'POST',
        headers: { authorization: 'Bearer desk-race-fixture', 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'approval', id: 'apr-desk-race' }),
      });
      expect(result.status).toBe(200);
      stop.resolve();
      await patrol;
      expect(deskRepo.listSnapshots(desk.id)).toEqual([
        expect.objectContaining({ last_run_id: approval?.runId, status: 'failed', progress: null }),
      ]);
      expect(tasks.getTask(approval!.taskId)?.status).toBe('cancelled');
      expect(tasks.getRun(approval!.runId)?.status).toBe('cancelled');
    } finally {
      stop.resolve();
      await patrol;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
    }
  });

  it('recovers old unverified approvals during real service startup without reissuing their digest', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-apr-recovery-'));
    tempDirs.push(home);
    const env = {
      ...process.env, PEGAS_HOME: home, PEGAS_API_TOKEN: 'legacy-approval-fixture', PEGAS_HOST: '127.0.0.1', PEGAS_PORT: '0',
      PEGAS_TELEGRAM_BOT_TOKEN: '', PEGAS_TELEGRAM_ALLOWED_USER_ID: '',
    };
    const config = loadConfig(env);
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const deskRepo = new DeskRepository(tx);
    const outbox = new AlwaysOnRepository(tx);
    const dir = join(home, 'desk');
    mkdirSync(dir);
    const desk = deskRepo.createDesk({ name: 'Fixture Desk', dir_path: dir, role_id: 'general', approval_policy: 'ask_human', dispatch_mode: 'off', enabled: true });
    const now = new Date().toISOString();
    for (const fixture of ['legacy', 'valid', 'budget']) {
      const taskId = `task-${fixture}`;
      const runId = `run-${fixture}`;
      tasks.insertTask(makeTask({ id: taskId, activeRunId: runId, status: fixture === 'budget' ? 'waiting_continue' : 'waiting_approval' }));
      seedRun(tasks, runId, taskId, home, now);
      const approval = {
        id: `apr-${fixture}`, taskId, runId, actionKind: fixture === 'budget' ? 'budget_override' as const : 'shell_exec' as const,
        summary: 'Verify local fixture', payloadPreview: 'Read report', status: 'pending' as const, createdAt: now,
      };
      ops.createApproval(approval);
      if (fixture === 'valid') recordApprovalLock(ops, approval.id, approval);
    }
    const pendingNotification = outbox.enqueueOutbox({
      targetChannel: 'web', priority: 'normal', kind: 'approval_request',
      taskId: 'task-legacy', runId: 'run-legacy', timelineEventId: null,
      summaryText: 'Old pending approval', payload: { markdown: 'Sample notification', actions: [] },
    });
    deskRepo.upsertSnapshot({
      desk_id: desk.id, subdir: '.', rule_hash: 'rule', rule_snapshot: '', files_hash: 'files',
      files_manifest_json: '{}', status: 'in_progress', progress: 'waiting_approval', last_note: null,
      last_run_id: 'run-legacy', last_checked_at: Date.now(), updated_at: Date.now(),
    });

    try {
      for (let boot = 0; boot < 2; boot += 1) {
        const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        const exited = once(child, 'exit');
        let logs = '';
        child.stdout.on('data', (chunk) => { logs += String(chunk); });
        child.stderr.on('data', (chunk) => { logs += String(chunk); });
        try {
          await vi.waitFor(() => {
            expect(child.exitCode, logs).toBeNull();
            expect(logs).toContain('listening');
          }, { timeout: 3000 });
          expect(tx.db.prepare("SELECT status, consumed_by_run_id FROM approvals WHERE id = 'apr-legacy'").get())
            .toMatchObject({ status: 'expired', consumed_by_run_id: null });
          expect(tx.db.prepare('SELECT status FROM outbox_messages WHERE id = ?').get(pendingNotification.id))
            .toMatchObject({ status: 'suppressed' });
          expect(ops.getKv('approval.lock.apr-legacy')).toBeNull();
          expect(tasks.getTask('task-legacy')).toMatchObject({ status: 'failed', activeRunId: 'run-legacy' });
          expect(tasks.getRun('run-legacy')).toMatchObject({ status: 'failed' });
          expect(deskRepo.listSnapshots(desk.id)).toEqual([expect.objectContaining({ status: 'interrupted', progress: null })]);
          expect(ops.listPendingApprovals().map((a) => a.id).sort()).toEqual(['apr-budget', 'apr-valid']);
        } finally {
          child.kill('SIGTERM');
          expect(await exited).toEqual([0, null]);
        }
      }
    } finally {
      tx.close();
    }
  }, 9000);

});
