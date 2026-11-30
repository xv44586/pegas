import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SubmitRunFeedbackInputSchema } from '../packages/contracts/src/index.js';
import { tryHandleFeedbackRoutes } from '../server/src/api/routes-feedback.js';
import { BriefingService } from '../server/src/domain/briefing-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { FeedbackRepository } from '../server/src/storage/repositories/feedback-repo.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];

function makeTestEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-ao08-feedback-'));
  dirs.push(dir);
  const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const memories = new MemoryRepository(tx);
  const ops = new OpsRepository(tx);
  const feedback = new FeedbackRepository(tx);
  return { dir, tx, projects, tasks, memories, ops, feedback };
}

function createMockRes() {
  let statusCode = 0;
  let body = '';
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(chunk?: string) {
      body = chunk ?? '';
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => statusCode,
    getJson: () => JSON.parse(body) as Record<string, unknown>,
  };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('AO-08 Run Feedback & Harness Review Log', () => {
  it('supports idempotent upsert flipping up -> down -> up while preserving id and createdAt', () => {
    const { tx, feedback } = makeTestEnv();

    const first = feedback.upsert({ runId: 'run-flip-1', rating: 'up' });
    expect(first.rating).toBe('up');
    expect(first.reasons).toEqual([]);
    expect(first.note).toBe('');

    const flipped = feedback.upsert({
      runId: 'run-flip-1',
      rating: 'down',
      reasons: ['wrong_route', 'missing_context', 'wrong_route'],
      note: 'Router routed to chat instead of coding worker',
    });
    expect(flipped.id).toBe(first.id);
    expect(flipped.createdAt).toBe(first.createdAt);
    expect(flipped.updatedAt >= first.updatedAt).toBe(true);
    expect(flipped.rating).toBe('down');
    expect(flipped.reasons).toEqual(['wrong_route', 'missing_context']);
    expect(flipped.note).toBe('Router routed to chat instead of coding worker');

    const countRow = tx.db
      .prepare("SELECT COUNT(*) AS c FROM run_feedback WHERE run_id = 'run-flip-1'")
      .get() as { c: number };
    expect(countRow.c).toBe(1);

    // Flipping back to up without explicit reasons clears previous failure reasons
    const restored = feedback.upsert({ runId: 'run-flip-1', rating: 'up' });
    expect(restored.id).toBe(first.id);
    expect(restored.createdAt).toBe(first.createdAt);
    expect(restored.rating).toBe('up');
    expect(restored.reasons).toEqual([]);

    tx.close();
  });

  it('auto-enriches taskId, executorId, workerProfile, routerTrace, and contextSnapshotPath from SQLite', () => {
    const { tx, tasks, feedback } = makeTestEnv();
    const now = new Date().toISOString();

    tasks.insertTask({
      id: 'task-enrich-1',
      projectId: null,
      title: 'Fix reconnect backoff',
      intent: 'Fix reconnect backoff timer',
      clarifiedGoal: 'Add exponential backoff capped at 30s',
      workspaceMode: { kind: 'none' },
      workerProfile: 'coding',
      executionMode: 'standard',
      executorId: 'pi',
      status: 'completed',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: 'run-enrich-1',
      createdAt: now,
      updatedAt: now,
    });

    tasks.insertRun({
      id: 'run-enrich-1',
      taskId: 'task-enrich-1',
      executorId: 'pi',
      executionMode: 'standard',
      status: 'succeeded',
      pgid: null,
      leaseExpiresAt: null,
      branchName: 'feat/reconnect',
      worktreePath: '/tmp/wt-reconnect',
      worktreeCleanedAt: null,
      executorSessionRef: null,
      contextSnapshotPath: '/tmp/artifacts/task-enrich-1/run-enrich-1/context-snapshot.json',
      summary: 'Updated backoff logic',
      errorMessage: null,
      startedAt: now,
      finishedAt: now,
      createdAt: now,
    });

    const routerTrace = {
      stage: 1,
      decision: { action: 'create_task', workerProfile: 'coding', confidence: 0.92 },
    };
    tasks.insertTimelineEvent({
      id: 'ev-enrich-1',
      taskId: 'task-enrich-1',
      runId: 'run-enrich-1',
      sourceChannel: 'web',
      externalMessageId: null,
      kind: 'delivery_card',
      content: 'Delivered backoff fix',
      steerConsumedByRunId: null,
      metadata: { routerTrace },
      createdAt: now,
    });

    const saved = feedback.upsert({
      runId: 'run-enrich-1',
      rating: 'down',
      reasons: ['over_edited'],
      note: 'Touched unrelated logging files',
    });

    expect(saved.taskId).toBe('task-enrich-1');
    expect(saved.eventId).toBe('ev-enrich-1');
    expect(saved.executorId).toBe('pi');
    expect(saved.workerProfile).toBe('coding');
    expect(saved.contextSnapshotPath).toBe('/tmp/artifacts/task-enrich-1/run-enrich-1/context-snapshot.json');
    expect(saved.routerTrace).toEqual(routerTrace);

    expect(feedback.getByRunId('run-enrich-1')).toEqual(saved);
    expect(feedback.listByTaskId('task-enrich-1')).toHaveLength(1);
    expect(feedback.listByRunIds(['run-enrich-1', 'nonexistent'])).toHaveLength(1);

    tx.close();
  });

  it('filters by rating and computes accurate summary counts and reasonCounts', () => {
    const { tx, feedback } = makeTestEnv();

    feedback.upsert({ runId: 'run-s1', rating: 'up', taskId: 'task-a' });
    feedback.upsert({
      runId: 'run-s2',
      rating: 'down',
      taskId: 'task-a',
      reasons: ['wrong_route', 'missing_context'],
      note: 'Missed pinned.md preference',
    });
    feedback.upsert({
      runId: 'run-s3',
      rating: 'down',
      taskId: 'task-b',
      reasons: ['wrong_route', 'wrong_tool'],
      note: 'Used wrong tool',
    });

    const downOnly = feedback.list({ rating: 'down' });
    expect(downOnly.items).toHaveLength(2);
    expect(downOnly.items.every((item) => item.rating === 'down')).toBe(true);
    expect(downOnly.summary).toEqual({
      total: 3,
      upCount: 1,
      downCount: 2,
      reasonCounts: {
        wrong_route: 2,
        missing_context: 1,
        wrong_tool: 1,
      },
    });

    const taskAOnly = feedback.list({ taskId: 'task-a' });
    expect(taskAOnly.items).toHaveLength(2);
    expect(taskAOnly.summary).toEqual({
      total: 2,
      upCount: 1,
      downCount: 1,
      reasonCounts: {
        wrong_route: 1,
        missing_context: 1,
      },
    });

    tx.close();
  });

  it('supports chat reply feedback with synthetic evt:<eventId> and taskId = null', () => {
    const { tx, tasks, feedback } = makeTestEnv();
    const now = new Date().toISOString();
    const chatTrace = { stage: 1, decision: { action: 'route_to_chat', confidence: 0.88 } };

    tasks.insertTimelineEvent({
      id: 'ev-chat-42',
      taskId: null,
      runId: null,
      sourceChannel: 'web',
      externalMessageId: null,
      kind: 'assistant_reply',
      content: 'Here is a quick explanation.',
      steerConsumedByRunId: null,
      metadata: { routerTrace: chatTrace },
      createdAt: now,
    });

    const saved = feedback.upsert({
      runId: 'evt:ev-chat-42',
      rating: 'down',
      reasons: ['wrong_route'],
      note: 'Should have created a coding task',
      taskId: null,
    });

    expect(saved.runId).toBe('evt:ev-chat-42');
    expect(saved.eventId).toBe('ev-chat-42');
    expect(saved.taskId).toBeNull();
    expect(saved.executorId).toBeNull();
    expect(saved.workerProfile).toBeNull();
    expect(saved.routerTrace).toEqual(chatTrace);

    tx.close();
  });

  it('includes Harness review summary in BriefingService when feedback exists', () => {
    const { tx, projects, tasks, memories, ops, feedback } = makeTestEnv();

    feedback.upsert({ runId: 'run-b1', rating: 'up' });
    feedback.upsert({
      runId: 'run-b2',
      rating: 'down',
      reasons: ['missed_requirement', 'missing_context'],
      note: 'Forgot edge case from spec',
      executorId: 'pi',
      workerProfile: 'coding',
    });

    const briefing = new BriefingService(projects, tasks, memories, ops, feedback).buildDailyBriefing();
    expect(briefing.feedbackSummary).toEqual({
      total: 2,
      upCount: 1,
      downCount: 1,
      reasonCounts: {
        missed_requirement: 1,
        missing_context: 1,
      },
    });
    expect(briefing.harnessFeedback).toBeDefined();
    expect(briefing.harnessFeedback?.sectionTitle).toBe('Harness 评测复盘');
    expect(briefing.harnessFeedback?.recentDownItems).toHaveLength(1);
    expect(briefing.harnessFeedback?.markdownSummary).toContain('Harness 评测复盘');
    expect(briefing.harnessFeedback?.markdownSummary).toContain('👍 1 / 👎 1');
    expect(briefing.harnessFeedback?.markdownSummary).toContain('Forgot edge case from spec');
    expect(briefing.harnessFeedback?.markdownSummary).toContain('未按要求改');

    tx.close();
  });

  it('rejects invalid rating, unknown reasons, excessive reasons, or oversized note via Zod schema', () => {
    expect(SubmitRunFeedbackInputSchema.safeParse({ rating: 'meh' }).success).toBe(false);
    expect(
      SubmitRunFeedbackInputSchema.safeParse({ rating: 'down', reasons: ['unknown_reason'] }).success,
    ).toBe(false);
    expect(
      SubmitRunFeedbackInputSchema.safeParse({
        rating: 'down',
        reasons: ['wrong_route', 'missing_context', 'wrong_tool', 'missed_requirement', 'over_edited', 'wrong_route'],
      }).success,
    ).toBe(false);
    expect(
      SubmitRunFeedbackInputSchema.safeParse({ rating: 'down', note: 'x'.repeat(1001) }).success,
    ).toBe(false);
    expect(
      SubmitRunFeedbackInputSchema.safeParse({
        rating: 'down',
        reasons: ['wrong_route'],
        note: 'Concise note',
      }).success,
    ).toBe(true);
  });

  it('handles feedback API routes directly without requiring TCP sockets', async () => {
    const { tx, feedback } = makeTestEnv();

    // 1. POST /v1/runs/:id/feedback (real runId)
    const postRes1 = createMockRes();
    const handled1 = await tryHandleFeedbackRoutes(
      { method: 'POST' } as IncomingMessage,
      postRes1.res,
      new URL('http://localhost/v1/runs/run-route-1/feedback'),
      {
        feedbackRepo: feedback,
        readJson: async () => ({
          rating: 'down',
          reasons: ['wrong_tool'],
          note: 'Called shell instead of file tool',
          taskId: 'task-route-1',
        }),
      },
    );
    expect(handled1).toBe(true);
    expect(postRes1.getStatus()).toBe(200);
    expect(postRes1.getJson()).toMatchObject({
      ok: true,
      feedback: {
        runId: 'run-route-1',
        taskId: 'task-route-1',
        rating: 'down',
        reasons: ['wrong_tool'],
      },
    });

    // 2. POST /v1/runs/evt%3Aev-chat-9/feedback (URL-encoded synthetic chat event ID)
    const postRes2 = createMockRes();
    await tryHandleFeedbackRoutes(
      { method: 'POST' } as IncomingMessage,
      postRes2.res,
      new URL('http://localhost/v1/runs/evt%3Aev-chat-9/feedback'),
      {
        feedbackRepo: feedback,
        readJson: async () => ({ rating: 'up' }),
      },
    );
    expect(postRes2.getStatus()).toBe(200);
    expect(postRes2.getJson()).toMatchObject({
      ok: true,
      feedback: {
        runId: 'evt:ev-chat-9',
        eventId: 'ev-chat-9',
        rating: 'up',
      },
    });

    // 3. Invalid payload -> 400
    const badRes = createMockRes();
    await tryHandleFeedbackRoutes(
      { method: 'POST' } as IncomingMessage,
      badRes.res,
      new URL('http://localhost/v1/runs/run-route-1/feedback'),
      {
        feedbackRepo: feedback,
        readJson: async () => ({ rating: 'invalid_value' }),
      },
    );
    expect(badRes.getStatus()).toBe(400);

    // 4. GET /v1/ops/feedback?rating=down
    const opsRes = createMockRes();
    const handledOps = await tryHandleFeedbackRoutes(
      { method: 'GET' } as IncomingMessage,
      opsRes.res,
      new URL('http://localhost/v1/ops/feedback?rating=down'),
      {
        feedbackRepo: feedback,
        readJson: async () => ({}),
      },
    );
    expect(handledOps).toBe(true);
    expect(opsRes.getStatus()).toBe(200);
    expect(opsRes.getJson()).toMatchObject({
      summary: { total: 2, upCount: 1, downCount: 1, reasonCounts: { wrong_tool: 1 } },
    });
    expect((opsRes.getJson().items as unknown[]).length).toBe(1);

    // 5. GET /v1/tasks/:id/feedback
    const taskRes = createMockRes();
    const handledTask = await tryHandleFeedbackRoutes(
      { method: 'GET' } as IncomingMessage,
      taskRes.res,
      new URL('http://localhost/v1/tasks/task-route-1/feedback'),
      {
        feedbackRepo: feedback,
        readJson: async () => ({}),
      },
    );
    expect(handledTask).toBe(true);
    expect(taskRes.getStatus()).toBe(200);
    expect((taskRes.getJson().items as Array<{ runId: string }>)).toHaveLength(1);
    expect((taskRes.getJson().items as Array<{ runId: string }>)[0]?.runId).toBe('run-route-1');

    tx.close();
  });
});
