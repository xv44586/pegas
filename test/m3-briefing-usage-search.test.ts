import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BriefingService } from '../server/src/domain/briefing-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { PureRouterService } from '../server/src/domain/router-service.js';
import { SearchAndUsageService } from '../server/src/domain/search-and-usage.js';
import { createDshAdapter } from '../server/src/executor/adapters/dsh-adapter.js';
import { createPiAdapter } from '../server/src/executor/adapters/pi-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('M3 Briefing, Multi-Dim Token Usage, Global Search & Dual Adapters', () => {
  it('aggregates usage across project/model/source/executor dimensions and searches FTS5 globally', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-v2-m3-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const memories = new MemoryRepository(tx);
    const ops = new OpsRepository(tx);
    const su = new SearchAndUsageService(tx);
    const now = new Date().toISOString();

    projects.upsert({
      id: 'proj-toy',
      name: '智能玩具服务端',
      description: 'ESP32 backend',
      workspacePaths: [],
      worktreeBootstrapCmd: null,
      defaultExecutor: 'dsh',
      mergePolicy: 'manual',
      allowedConnectionIds: [],
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    ops.recordUsage({
      source: 'executor',
      projectId: 'proj-toy',
      taskId: null,
      runId: null,
      executorId: 'dsh',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      inputTokens: 10000,
      outputTokens: 2000,
      cacheReadTokens: 7000,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.08,
    });
    ops.recordUsage({
      source: 'router',
      projectId: null,
      taskId: null,
      runId: null,
      executorId: null,
      provider: 'deepseek',
      model: 'deepseek-flash',
      inputTokens: 2000,
      outputTokens: 100,
      cacheReadTokens: 1500,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.001,
    });

    ops.recordUsage({
      source: 'chat',
      projectId: null,
      taskId: null,
      runId: null,
      executorId: null,
      provider: 'deepseek',
      model: 'deepseek-chat',
      inputTokens: 500,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.0005,
    });
    ops.recordUsage({
      source: 'chat',
      projectId: null,
      taskId: null,
      runId: null,
      executorId: null,
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 300,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.0002,
    });

    const since = new Date(Date.now() - 3600 * 1000).toISOString();
    const byProject = su.aggregateUsage(since, 'project');
    expect(byProject[0]).toMatchObject({ key: 'proj-toy', label: '智能玩具服务端', projectName: '智能玩具服务端' });
    expect(byProject.find((row) => row.key === 'chat')).toMatchObject({ label: '快速回复（chat）', totalTokens: 1100 });
    expect(byProject.find((row) => row.key === 'unassigned')).toMatchObject({ label: '未归属', totalTokens: 2100 });
    expect(su.aggregateUsage(since, 'source')).toHaveLength(3);

    su.indexTaskOrArtifact({
      entityType: 'task',
      entityId: 't-ws',
      projectId: 'proj-toy',
      title: '设备心跳 WebSocket 接口',
      body: '实现 5s ping 与 15s 超时断线检测',
    });
    expect(su.globalSearch('心跳').length).toBeGreaterThanOrEqual(1);

    const briefing = new BriefingService(projects, tasks, memories, ops).buildDailyBriefing();
    expect(briefing.byProject).toHaveLength(1);
    expect(briefing.yesterdaySpendUsd).toBeGreaterThan(0);

    // Dual adapter registration (dsh + pi) through unified registry
    const reg = new ExecutorRegistry();
    reg.register(createDshAdapter());
    reg.register(createPiAdapter());
    expect(reg.listIds()).toEqual(['dsh', 'pi']);

    tx.close();
  });

  it('intercepts low-confidence Stage 1 router decisions with conservative confirmation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-v2-router1-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const ops = new OpsRepository(tx);
    const fakeLlm = {
      async completeJson() {
        return {
          content: JSON.stringify({
            action: 'continue_task',
            taskId: 't-1',
            subAction: 'steer_running',
            instruction: '改一下',
            confidence: 0.55,
          }),
          provider: 'mock',
          model: 'mock-router',
          inputTokens: 500,
          outputTokens: 40,
          cacheReadTokens: 400,
          estimatedCostUsd: 0.0001,
        };
      },
    };
    const router = new PureRouterService(fakeLlm, ops, join(dir, 'memory'));
    const outcome = await router.enqueueRoute({ text: '顺便改一下那个地方' }, [], [], []);
    expect(outcome.kind).toBe('needs_confirmation');
    tx.close();
  });
});
