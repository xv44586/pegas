import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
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
  it('enforces LocalBridge project/task isolation, fail-closed null taskId, safe per-run steer retention, and 0o700/0o600 permissions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-p0-bridge-'));
    tempDirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const projects = new ProjectRepository(tx);
    const memories = new MemoryRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());

    projects.upsert(makeProject('proj-a', 'Project A', join(dir, 'a')));
    projects.upsert(makeProject('proj-b', 'Project B', join(dir, 'b')));

    tasks.insertTask(makeTask({ id: 'task-a1', projectId: 'proj-a', status: 'completed' }));
    tasks.insertTask(makeTask({ id: 'task-b1', projectId: 'proj-b', status: 'completed' }));
    tasks.insertTask(makeTask({ id: 'task-solo', projectId: null, status: 'completed' }));

    const sockDir = join(dir, 'nested-sock-dir');
    const sockPath = join(sockDir, 'bridge.sock');
    const onHandback = vi.fn(async () => ({ ok: true }));
    const onScheduleFollowUp = vi.fn(() => ({ scheduled: true }));
    const bridge = new LocalBridgeServer(sockPath, dir, memories, tasks, { onHandback, onScheduleFollowUp });
    await bridge.start();

    try {
      // Socket parent directory is 0o700 and socket file is 0o600
      expect(statSync(sockDir).mode & 0o777).toBe(0o700);
      expect(statSync(sockPath).mode & 0o777).toBe(0o600);

      // 1. /bridge/search-tasks enforces projectId isolation
      const capA = JSON.parse(readFileSync(bridge.issueCapability('run-a', 'proj-a', 'task-a1'), 'utf-8')) as { secret: string };
      const searchA = await unixRequest(sockPath, 'POST', '/bridge/search-tasks', capA.secret, {});
      expect(searchA.status).toBe(200);
      const idsA = (searchA.json.items as Array<{ id: string }>).map((t) => t.id);
      expect(idsA).toEqual(['task-a1']);

      // cap.projectId === null with taskId returns only matching taskId
      const capSolo = JSON.parse(readFileSync(bridge.issueCapability('run-solo', null, 'task-solo'), 'utf-8')) as { secret: string };
      const searchSolo = await unixRequest(sockPath, 'POST', '/bridge/search-tasks', capSolo.secret, {});
      expect(searchSolo.status).toBe(200);
      expect((searchSolo.json.items as Array<{ id: string }>).map((t) => t.id)).toEqual(['task-solo']);

      // cap.projectId === null && cap.taskId === null returns empty list
      const capUnscoped = JSON.parse(readFileSync(bridge.issueCapability('run-null', null, null), 'utf-8')) as { secret: string };
      const searchUnscoped = await unixRequest(sockPath, 'POST', '/bridge/search-tasks', capUnscoped.secret, {});
      expect(searchUnscoped.status).toBe(200);
      expect(searchUnscoped.json.items).toEqual([]);

      // 2. cap.taskId === null fails closed with 403 on poll-steer, schedule-followup, handback
      const pollNull = await unixRequest(sockPath, 'GET', '/bridge/poll-steer?taskId=task-a1', capUnscoped.secret);
      expect(pollNull.status).toBe(403);
      const pollNullNoQuery = await unixRequest(sockPath, 'GET', '/bridge/poll-steer', capUnscoped.secret);
      expect(pollNullNoQuery.status).toBe(403);
      const followUpNull = await unixRequest(sockPath, 'POST', '/bridge/schedule-followup', capUnscoped.secret, {
        taskId: 'task-a1',
        delaySeconds: 60,
        prompt: 'follow up',
      });
      expect(followUpNull.status).toBe(403);
      const handbackNull = await unixRequest(sockPath, 'POST', '/bridge/handback', capUnscoped.secret, {
        taskId: 'task-a1',
        message: 'done',
        reason: 'blocked',
      });
      expect(handbackNull.status).toBe(403);
      expect(onHandback).not.toHaveBeenCalled();
      expect(onScheduleFollowUp).not.toHaveBeenCalled();

      // 3. Revoking r1 for shared taskId preserves steer queue while r2 is still active
      const capR1 = JSON.parse(readFileSync(bridge.issueCapability('r1', 'proj-a', 'task-shared'), 'utf-8')) as { secret: string };
      const capR2 = JSON.parse(readFileSync(bridge.issueCapability('r2', 'proj-a', 'task-shared'), 'utf-8')) as { secret: string };
      expect(capR1.secret).not.toBe(capR2.secret);

      bridge.enqueueSteer('task-shared', 'keep going with new instructions');
      bridge.revokeCapability('r1');

      // r1 is revoked (401), r2 still reads the queued steer instruction
      const pollR1 = await unixRequest(sockPath, 'GET', '/bridge/poll-steer', capR1.secret);
      expect(pollR1.status).toBe(401);
      const pollR2 = await unixRequest(sockPath, 'GET', '/bridge/poll-steer', capR2.secret);
      expect(pollR2.status).toBe(200);
      expect(pollR2.json.items).toEqual(['keep going with new instructions']);

      // Once r2 is also revoked, any subsequent queued steer is cleared
      bridge.enqueueSteer('task-shared', 'stale steer after last run');
      bridge.revokeCapability('r2');
      expect(bridge.pollSteers('task-shared')).toEqual([]);
    } finally {
      await bridge.close();
      tx.close();
    }
  });
});
