import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalRequestSchema,
  ArtifactKindSchema,
  DecisionContextSchema,
  SseMessageSchema,
  TaskLivenessHealthSchema,
  TaskLivenessSnapshotSchema,
  WatchdogReportModeSchema,
  type SseMessage,
  type Task,
} from '../packages/contracts/src/index.js';
import { tryHandleWatchdogRoutes } from '../server/src/api/routes-watchdog.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { BriefingService } from '../server/src/domain/briefing-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TaskWatchdog } from '../server/src/domain/task-watchdog.js';
import type { ExecutorAdapter, ExecutorEvent, ExecutorHandle } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { SingleProcessScheduler } from '../server/src/scheduler/scheduler.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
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

function createTestEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-ao07-'));
  tempDirs.push(dir);
  const tx = new TransactionManager(join(dir, 'pegas.db'));
  const masker = new PrivacyMasker();
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, masker);
  const memories = new MemoryRepository(tx);
  const ops = new OpsRepository(tx);
  const alwaysOn = new AlwaysOnRepository(tx);
  const sse = new SseHub();
  const receivedSse: SseMessage[] = [];
  const origBroadcast = sse.broadcast.bind(sse);
  sse.broadcast = (msg: SseMessage) => {
    receivedSse.push(msg);
    origBroadcast(msg);
  };
  return { dir, tx, masker, projects, tasks, memories, ops, alwaysOn, sse, receivedSse };
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  const now = '2026-11-30T10:00:00.000Z';
  return {
    id,
    projectId: null,
    title: `Task ${id}`,
    intent: 'Run background build and tests',
    clarifiedGoal: 'Run background build and tests',
    workspaceMode: { kind: 'none' },
    workerProfile: 'coding',
    executionMode: 'standard',
    executorId: 'mock',
    status: 'running',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: `run-${id}`,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createFakeHttpResponse(): {
  res: ServerResponse;
  status: () => number;
  json: () => Record<string, unknown>;
} {
  let statusCode = 200;
  let body = '';
  const ee = new EventEmitter();
  const res = Object.assign(ee, {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    write(chunk: string) {
      body += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
      return res;
    },
  }) as unknown as ServerResponse;
  return {
    res,
    status: () => statusCode,
    json: () => JSON.parse(body || '{}') as Record<string, unknown>,
  };
}

describe('AO-07 Contracts, TaskWatchdog, Router Anti-Noise Gate & Routes', () => {
  it('validates watchdog, decisionContext, approval, SSE run_liveness, and extended artifact kind contracts', () => {
    expect(TaskLivenessHealthSchema.options).toEqual(['healthy', 'quiet', 'stalled']);
    expect(WatchdogReportModeSchema.options).toEqual(['silent', 'ambient_update', 'escalate_stalled']);

    for (const kind of ['screenshot', 'diff', 'test_output', 'file', 'report', 'audio', 'image', 'diagram', 'video', 'doc_diff']) {
      expect(ArtifactKindSchema.parse(kind)).toBe(kind);
    }

    const decision = DecisionContextSchema.parse({
      background: '源自 10:00 的后台构建任务',
      decision: '选择恢复方式',
      impact: '仅重跑当前任务，不修改主分支',
      recommendedOption: '继续等待 5 分钟',
      options: ['继续等待 5 分钟', '中止并重跑'],
    });
    expect(decision.riskLevel).toBe('medium');

    const legacyApproval = ApprovalRequestSchema.parse({
      id: 'apr-1',
      taskId: 'task-1',
      runId: 'run-1',
      actionKind: 'git_merge',
      summary: 'Merge branch',
      payloadPreview: 'git merge feat/x',
      status: 'pending',
      createdAt: '2026-11-30T10:00:00.000Z',
    });
    expect(legacyApproval.decisionContext).toBeUndefined();

    const richApproval = ApprovalRequestSchema.parse({
      ...legacyApproval,
      decisionContext: decision,
    });
    expect(richApproval.decisionContext?.recommendedOption).toBe('继续等待 5 分钟');

    const snapshot = TaskLivenessSnapshotSchema.parse({
      taskId: 'task-1',
      runId: 'run-1',
      health: 'healthy',
      elapsedSec: 30,
      lastActivityAgoSec: 5,
      currentPhase: '正在运行 vitest',
      tailPreview: '✓ 4 passed',
      lastCheckedAt: '2026-11-30T10:00:30.000Z',
      processAlive: true,
      leaseExpired: false,
      reportMode: 'silent',
    });
    const sseMsg = SseMessageSchema.parse({ type: 'run_liveness', snapshot });
    expect(sseMsg.type).toBe('run_liveness');
  });

  it('keeps healthy runs silent (SSE run_liveness only, zero timeline/outbox spam)', () => {
    const { tx, tasks, sse, masker, alwaysOn, ops, receivedSse } = createTestEnv();
    try {
      const baseMs = Date.parse('2026-11-30T10:00:00.000Z');
      let nowMs = baseMs + 30_000;
      const task = makeTask('t-healthy', { activeRunId: 'run-healthy' });
      tasks.insertTask(task);
      tasks.insertRun({
        id: 'run-healthy',
        taskId: task.id,
        executorId: 'mock',
        executionMode: 'standard',
        status: 'running',
        pgid: 4242,
        leaseExpiresAt: new Date(baseMs + 600_000).toISOString(),
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: new Date(baseMs).toISOString(),
        finishedAt: null,
        createdAt: new Date(baseMs).toISOString(),
      });

      const watchdog = new TaskWatchdog(
        { tasks, sse, masker, alwaysOn, ops },
        { nowFn: () => nowMs, isProcessAliveFn: () => true },
      );
      watchdog.recordRunStarted({
        taskId: task.id,
        runId: 'run-healthy',
        taskTitle: task.title,
        executorId: 'mock',
        pgid: 4242,
        phase: '正在运行 vitest',
        startedAtMs: baseMs,
      });
      watchdog.recordRunActivity(task.id, {
        runId: 'run-healthy',
        outputChunk: 'Test Files 1 passed',
        atMs: baseMs + 25_000,
      });

      const snap = watchdog.probeTask(task.id);
      expect(snap).not.toBeNull();
      expect(snap?.health).toBe('healthy');
      expect(snap?.reportMode).toBe('silent');
      expect(snap?.elapsedSec).toBe(30);
      expect(snap?.lastActivityAgoSec).toBe(5);
      expect(snap?.processAlive).toBe(true);
      expect(snap?.leaseExpired).toBe(false);

      expect(receivedSse.filter((m) => m.type === 'run_liveness')).toHaveLength(1);
      expect(tasks.listTimelineEvents(20, task.id)).toHaveLength(0);
      expect(alwaysOn.listPendingOutbox(20)).toHaveLength(0);
    } finally {
      tx.close();
    }
  });

  it('handles quiet runs with ambient_update, respects threshold & Past Messages deduplication', () => {
    const { tx, tasks, sse, masker, alwaysOn, ops, receivedSse } = createTestEnv();
    try {
      const baseMs = Date.parse('2026-11-30T10:00:00.000Z');
      let nowMs = baseMs + 120_000; // 2 min elapsed, 2 min quiet (< 10 min ambient threshold)
      const task = makeTask('t-quiet', { activeRunId: 'run-quiet' });
      tasks.insertTask(task);
      tasks.insertRun({
        id: 'run-quiet',
        taskId: task.id,
        executorId: 'mock',
        executionMode: 'standard',
        status: 'running',
        pgid: 5151,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: new Date(baseMs).toISOString(),
        finishedAt: null,
        createdAt: new Date(baseMs).toISOString(),
      });

      const watchdog = new TaskWatchdog(
        { tasks, sse, masker, alwaysOn, ops },
        { nowFn: () => nowMs, isProcessAliveFn: () => true },
      );
      watchdog.recordRunStarted({
        taskId: task.id,
        runId: 'run-quiet',
        taskTitle: task.title,
        pgid: 5151,
        phase: '正在编译 TypeScript',
        startedAtMs: baseMs,
      });

      // 1) Quiet but below ambientNoticeThresholdSec (600s): SSE only, no timeline/outbox
      const snapEarly = watchdog.probeTask(task.id);
      expect(snapEarly?.health).toBe('quiet');
      expect(snapEarly?.reportMode).toBe('ambient_update');
      expect(receivedSse.filter((m) => m.type === 'run_liveness')).toHaveLength(1);
      expect(tasks.listTimelineEvents(20, task.id)).toHaveLength(0);
      expect(alwaysOn.listPendingOutbox(20)).toHaveLength(0);

      // 2) Activity at 9m, now at 11m (elapsed=660s >= 600s, quiet=120s >= 90s): emits 1 gentle ambient note
      watchdog.recordRunActivity(task.id, { runId: 'run-quiet', atMs: baseMs + 540_000 });
      nowMs = baseMs + 660_000;
      const snapLong = watchdog.probeTask(task.id);
      expect(snapLong?.health).toBe('quiet');
      expect(snapLong?.reportMode).toBe('ambient_update');
      expect(tasks.listTimelineEvents(20, task.id)).toHaveLength(1);
      const pending = alwaysOn.listPendingOutbox(20);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.kind).toBe('followup_nudge');

      // 3) Repeated probe within cooldown: deduplicated (no second notice)
      nowMs = baseMs + 720_000;
      watchdog.probeTask(task.id);
      expect(tasks.listTimelineEvents(20, task.id)).toHaveLength(1);

      // 4) Mark outbox sent as Past Messages, instantiate fresh Watchdog (simulating restart):
      //    Past Messages must prevent emitting a duplicate ambient notice!
      alwaysOn.markOutboxSent(pending[0]!.id, 'web-1');
      // Update sent_at to match simulated clock so Past Messages window check sees it as recent
      tx.db.prepare('UPDATE outbox_messages SET sent_at = ? WHERE id = ?').run(new Date(baseMs + 660_000).toISOString(), pending[0]!.id);

      const restartedWatchdog = new TaskWatchdog(
        { tasks, sse, masker, alwaysOn, ops },
        { nowFn: () => baseMs + 700_000, isProcessAliveFn: () => true },
      );
      restartedWatchdog.recordRunStarted({
        taskId: task.id,
        runId: 'run-quiet',
        taskTitle: task.title,
        pgid: 5151,
        startedAtMs: baseMs,
      });
      restartedWatchdog.recordRunActivity(task.id, { runId: 'run-quiet', atMs: baseMs + 560_000 });
      restartedWatchdog.probeTask(task.id);
      expect(tasks.listTimelineEvents(20, task.id)).toHaveLength(1);
    } finally {
      tx.close();
    }
  });

  it('escalates stalled runs (silence > 5m, leaseExpired, or dead pgid) with 3-sec decisionContext and epoch dedup', () => {
    const { tx, tasks, sse, masker, alwaysOn, ops } = createTestEnv();
    try {
      const baseMs = Date.parse('2026-11-30T10:00:00.000Z');
      let nowMs = baseMs + 360_000; // 6 minutes silence -> stalled
      let alive = true;

      const taskSilence = makeTask('t-stalled-silence', { activeRunId: 'run-s1' });
      tasks.insertTask(taskSilence);
      tasks.insertRun({
        id: 'run-s1',
        taskId: taskSilence.id,
        executorId: 'mock',
        executionMode: 'standard',
        status: 'running',
        pgid: 6001,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: new Date(baseMs).toISOString(),
        finishedAt: null,
        createdAt: new Date(baseMs).toISOString(),
      });

      const watchdog = new TaskWatchdog(
        { tasks, sse, masker, alwaysOn, ops },
        { nowFn: () => nowMs, isProcessAliveFn: () => alive },
      );
      watchdog.recordRunStarted({
        taskId: taskSilence.id,
        runId: 'run-s1',
        taskTitle: taskSilence.title,
        pgid: 6001,
        phase: '正在执行集成测试',
        startedAtMs: baseMs,
      });
      watchdog.recordRunActivity(taskSilence.id, {
        runId: 'run-s1',
        outputChunk: 'waiting for worker response...',
        atMs: baseMs + 10_000,
      });

      const snap1 = watchdog.probeTask(taskSilence.id);
      expect(snap1?.health).toBe('stalled');
      expect(snap1?.reportMode).toBe('escalate_stalled');

      const events1 = tasks.listTimelineEvents(20, taskSilence.id);
      expect(events1).toHaveLength(1);
      const ctx = DecisionContextSchema.parse(events1[0]?.metadata.decisionContext);
      expect(ctx.riskLevel).toBe('medium');
      expect(ctx.recommendedOption).toBe('继续等待 5 分钟');
      expect(ctx.options).toEqual(['继续等待 5 分钟', '发送纠偏指令', '中止并重跑']);
      expect(ctx.impact).not.toContain('builtin');
      expect(ctx.background).toContain('正在执行集成测试');
      expect(ctx.rawDetail).toContain('waiting for worker response...');

      const outbox1 = alwaysOn.listPendingOutbox(20);
      expect(outbox1).toHaveLength(1);
      expect(outbox1[0]?.priority).toBe('urgent');
      expect(outbox1[0]?.payload.actions).toEqual([
        { label: '继续等待 5 分钟', actionId: `watchdog_wait:${taskSilence.id}`, style: 'primary' },
        { label: '发送纠偏指令', actionId: `watchdog_steer:${taskSilence.id}`, style: 'secondary' },
        { label: '中止并重跑', actionId: `watchdog_rerun:${taskSilence.id}`, style: 'danger' },
      ]);

      // Repeated probe during same stalled epoch -> deduplicated!
      nowMs += 60_000;
      watchdog.probeTask(taskSilence.id);
      expect(tasks.listTimelineEvents(20, taskSilence.id)).toHaveLength(1);
      expect(alwaysOn.listPendingOutbox(20)).toHaveLength(1);

      // Activity resumes -> new stalled epoch later triggers once more
      watchdog.recordRunActivity(taskSilence.id, { runId: 'run-s1', atMs: nowMs });
      nowMs += 350_000;
      watchdog.probeTask(taskSilence.id);
      expect(tasks.listTimelineEvents(20, taskSilence.id)).toHaveLength(2);

      // Dead pgid triggers stalled immediately even with recent activity
      const taskDead = makeTask('t-stalled-dead', { activeRunId: 'run-dead' });
      tasks.insertTask(taskDead);
      tasks.insertRun({
        id: 'run-dead',
        taskId: taskDead.id,
        executorId: 'mock',
        executionMode: 'standard',
        status: 'running',
        pgid: 99999,
        leaseExpiresAt: null,
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: new Date(nowMs).toISOString(),
        finishedAt: null,
        createdAt: new Date(nowMs).toISOString(),
      });
      alive = false;
      const snapDead = watchdog.probeTask(taskDead.id);
      expect(snapDead?.health).toBe('stalled');
      expect(snapDead?.processAlive).toBe(false);
      expect(snapDead?.reportMode).toBe('escalate_stalled');

      // Expired lease triggers stalled even when processAlive is true
      alive = true;
      const taskLease = makeTask('t-stalled-lease', { activeRunId: 'run-lease' });
      tasks.insertTask(taskLease);
      tasks.insertRun({
        id: 'run-lease',
        taskId: taskLease.id,
        executorId: 'mock',
        executionMode: 'standard',
        status: 'running',
        pgid: 7007,
        leaseExpiresAt: new Date(nowMs - 5_000).toISOString(),
        branchName: null,
        worktreePath: null,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: null,
        summary: null,
        errorMessage: null,
        startedAt: new Date(nowMs - 10_000).toISOString(),
        finishedAt: null,
        createdAt: new Date(nowMs - 10_000).toISOString(),
      });
      const snapLease = watchdog.probeTask(taskLease.id);
      expect(snapLease?.health).toBe('stalled');
      expect(snapLease?.leaseExpired).toBe(true);
      expect(snapLease?.reportMode).toBe('escalate_stalled');
    } finally {
      tx.close();
    }
  });

  it('wires RunManager activity into TaskWatchdog with redacted tailPreview and cleans up on completion', async () => {
    const { dir, tx, projects, tasks, ops, alwaysOn, sse, masker } = createTestEnv();
    try {
      const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: 'test-token-ao07' });
      const watchdog = new TaskWatchdog({ tasks, sse, masker, alwaysOn, ops }, { isProcessAliveFn: () => true });

      let releaseFinish: (() => void) | null = null;
      const gate = new Promise<void>((resolve) => {
        releaseFinish = resolve;
      });
      let markMidstream: (() => void) | null = null;
      const midstreamReady = new Promise<void>((resolve) => {
        markMidstream = resolve;
      });

      const streamingAdapter: ExecutorAdapter = {
        id: 'stream-mock',
        async healthCheck() {
          return { ok: true };
        },
        async startRun(): Promise<ExecutorHandle> {
          async function* stream(): AsyncGenerator<ExecutorEvent> {
            yield { type: 'tool_start', callId: 'c-1', toolName: 'run_shell', argsPreview: 'pnpm test' };
            yield {
              type: 'text_delta',
              text: 'line1\nline2\nline3\nline4\ntoken=sk-secret1234567890123456789012345\naws=AKIAIOSFODNN7EXAMPLE',
            };
            yield { type: 'tool_end', callId: 'c-1', ok: true, outputPreview: 'PASS Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk' };
            markMidstream?.();
            await gate;
            yield { type: 'completed', summary: 'All tests passed.' };
          }
          return {
            pgid: process.pid,
            events: stream,
            steer: async () => undefined,
            resolveApproval: async () => undefined,
            cancel: async () => {
              releaseFinish?.();
            },
          };
        },
      };

      const registry = new ExecutorRegistry();
      registry.register(streamingAdapter);
      const runManager = new RunManager(
        config, projects, tasks, ops, registry, sse,
        undefined, undefined, undefined, undefined, undefined, undefined, alwaysOn, undefined, undefined, watchdog,
      );

      const task = makeTask('t-wire', { executorId: 'stream-mock', activeRunId: 'run-wire' });
      tasks.insertTask(task);
      await runManager.startRun(task, 'run-wire');
      await midstreamReady;

      const midSnap = watchdog.getSnapshot(task.id);
      expect(midSnap).not.toBeNull();
      expect(midSnap?.currentPhase).toContain('run_shell');
      expect(midSnap?.tailPreview).toContain('[REDACTED_API_KEY]');
      expect(midSnap?.tailPreview).toContain('[REDACTED_AWS_KEY]');
      expect(midSnap?.tailPreview).toContain('[REDACTED_JWT]');
      expect(midSnap?.tailPreview).not.toContain('sk-secret1234567890123456789012345');
      expect(midSnap?.tailPreview).not.toContain('AKIAIOSFODNN7EXAMPLE');
      // Rolling last 5 lines cap
      expect(midSnap?.tailPreview.split('\n').length).toBeLessThanOrEqual(5);

      releaseFinish!();
      await new Promise((r) => setTimeout(r, 30));
      expect(watchdog.getSnapshot(task.id)).toBeNull();
    } finally {
      tx.close();
    }
  });

  it('serves POST /v1/tasks/:id/probe, GET /v1/ops/liveness, and scheduler watchdog tick', async () => {
    const { tx, projects, tasks, memories, ops, alwaysOn, sse, masker, receivedSse } = createTestEnv();
    try {
      const runningTask = makeTask('t-api-run', { activeRunId: 'run-api-1' });
      const doneTask = makeTask('t-api-done', { status: 'completed', activeRunId: null });
      tasks.insertTask(runningTask);
      tasks.insertTask(doneTask);

      const watchdog = new TaskWatchdog({ tasks, sse, masker, alwaysOn, ops }, { isProcessAliveFn: () => true });
      watchdog.recordRunStarted({
        taskId: runningTask.id,
        runId: 'run-api-1',
        taskTitle: runningTask.title,
        pgid: process.pid,
        phase: '正在执行 lint',
      });

      // 1) GET /v1/ops/liveness
      const liveRes = createFakeHttpResponse();
      const handledLive = await tryHandleWatchdogRoutes(
        { method: 'GET' } as IncomingMessage,
        liveRes.res,
        new URL('http://localhost/v1/ops/liveness'),
        { watchdog, tasks },
      );
      expect(handledLive).toBe(true);
      expect(liveRes.status()).toBe(200);
      const liveBody = liveRes.json();
      expect(Array.isArray(liveBody.snapshots)).toBe(true);
      expect((liveBody.snapshots as Array<{ taskId: string }>).map((s) => s.taskId)).toEqual(['t-api-run']);
      expect(typeof liveBody.checkedAt).toBe('string');

      // 2) POST /v1/tasks/:id/probe for running task
      const probeRunRes = createFakeHttpResponse();
      await tryHandleWatchdogRoutes(
        { method: 'POST' } as IncomingMessage,
        probeRunRes.res,
        new URL('http://localhost/v1/tasks/t-api-run/probe'),
        { watchdog, tasks },
      );
      expect(probeRunRes.status()).toBe(200);
      const probeRunBody = probeRunRes.json();
      expect(probeRunBody.ok).toBe(true);
      expect((probeRunBody.snapshot as { taskId: string; currentPhase: string }).taskId).toBe('t-api-run');
      expect(receivedSse.some((m) => m.type === 'run_liveness' && m.snapshot.taskId === 't-api-run')).toBe(true);

      // 3) POST /v1/tasks/:id/probe for completed task -> snapshot: null, status: 'completed'
      const probeDoneRes = createFakeHttpResponse();
      await tryHandleWatchdogRoutes(
        { method: 'POST' } as IncomingMessage,
        probeDoneRes.res,
        new URL('http://localhost/v1/tasks/t-api-done/probe'),
        { watchdog, tasks },
      );
      expect(probeDoneRes.status()).toBe(200);
      expect(probeDoneRes.json()).toEqual({ ok: true, snapshot: null, status: 'completed' });

      // 4) POST /v1/tasks/:id/probe for missing task -> 404
      const probeMissingRes = createFakeHttpResponse();
      await tryHandleWatchdogRoutes(
        { method: 'POST' } as IncomingMessage,
        probeMissingRes.res,
        new URL('http://localhost/v1/tasks/t-does-not-exist/probe'),
        { watchdog, tasks },
      );
      expect(probeMissingRes.status()).toBe(404);

      // 5) SingleProcessScheduler optional watchdog tick
      const beforeSseCount = receivedSse.filter((m) => m.type === 'run_liveness').length;
      const briefing = new BriefingService(projects, tasks, memories, ops);
      const scheduler = new SingleProcessScheduler(ops, briefing, async () => undefined, alwaysOn, undefined, watchdog);
      await scheduler.tick();
      expect(receivedSse.filter((m) => m.type === 'run_liveness').length).toBeGreaterThan(beforeSseCount);
    } finally {
      tx.close();
    }
  });
});
