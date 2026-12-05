import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { evaluateTurnChecks, formatUsageReceipt, RunTelemetryTracker } from '../server/src/domain/turn-checks.js';
import type { ExecutorAdapter, ExecutorEvent, ExecutorHandle } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AO-08 Zero-LLM Turn Checks & Single-Line Redacted Usage Receipt', () => {
  it('flags empty delivery, unhandled tool errors, terse delivery, and near-limit budgets deterministically', () => {
    expect(evaluateTurnChecks({ summary: '   ', toolSteps: 0, budgetLimit: 200, failedToolCalls: 0 })).toMatchObject({
      status: 'fail',
      flaggedCount: 1,
    });

    const unhandled = evaluateTurnChecks({
      summary: 'Everything completed smoothly and tests are green.',
      toolSteps: 4,
      budgetLimit: 200,
      failedToolCalls: 2,
    });
    expect(unhandled.status).toBe('warn');
    expect(unhandled.checks.map((c) => c.code)).toContain('unhandled_tool_error');

    const acknowledged = evaluateTurnChecks({
      summary: 'One command failed initially, so I retried with a fallback and verified the fix.',
      toolSteps: 4,
      budgetLimit: 200,
      failedToolCalls: 1,
    });
    expect(acknowledged.status).toBe('pass');
    expect(acknowledged.flaggedCount).toBe(0);

    const nearLimitAndTerse = evaluateTurnChecks({
      summary: 'Done.',
      toolSteps: 185,
      budgetLimit: 200,
      failedToolCalls: 0,
    });
    expect(nearLimitAndTerse.status).toBe('warn');
    expect(nearLimitAndTerse.checks.map((c) => c.code)).toEqual([
      'terse_delivery_after_tools',
      'step_budget_near_limit',
    ]);
  });

  it('formats a single-line redacted usage receipt with real cacheHitRatio', () => {
    const receipt = formatUsageReceipt({
      executorId: 'builtin',
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 2000,
      outputTokens: 500,
      cacheReadTokens: 1000,
      estimatedCostUsd: 0.0035,
      durationMs: 1500,
      toolSteps: 3,
    });
    expect(receipt.cacheHitRatio).toBe(0.5);
    expect(receipt.line).toBe('builtin · gpt-4o-mini · 2.0k in / 500 out · cache 50% · $0.0035 · 1.5s · 3 tools');
    expect(receipt.line).not.toContain('\n');

    const tracker = new RunTelemetryTracker();
    tracker.recordUsage({
      provider: 'anthropic',
      model: 'claude-3-7',
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 250,
      estimatedCostUsd: 0.01,
    });
    tracker.recordToolResult(false);
    const out = tracker.finalize({ executorId: 'mock', summary: 'All set and done!', toolSteps: 2, budgetLimit: 50 });
    expect(out.turnChecks.status).toBe('warn');
    expect(out.usageReceipt.cacheHitRatio).toBe(0.25);
  });

  it('wires turnChecks and usageReceipt onto delivery_card metadata and audit log end-to-end via RunManager', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-ao08-e2e-'));
    tempDirs.push(home);
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'tc-tok' });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const projects = new ProjectRepository(tx);
    const sse = new SseHub();

    const fakeAdapter: ExecutorAdapter = {
      id: 'mock',
      async healthCheck() {
        return { ok: true };
      },
      async startRun(): Promise<ExecutorHandle> {
        return {
          pgid: process.pid,
          async *events(): AsyncIterable<ExecutorEvent> {
            yield { type: 'tool_start', callId: 'c1', toolName: 'run_shell', argsPreview: 'pnpm test' };
            yield { type: 'tool_end', callId: 'c1', ok: false, exitCode: 1, outputPreview: 'AssertionError' };
            yield {
              type: 'usage',
              provider: 'mock-prov',
              model: 'mock-model',
              inputTokens: 1500,
              outputTokens: 300,
              cacheReadTokens: 600,
              cacheWriteTokens: 0,
              estimatedCostUsd: 0.0021,
            };
            yield { type: 'completed', summary: 'Updated the module cleanly and everything looks great.' };
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {},
        };
      },
    };

    const executors = new ExecutorRegistry();
    executors.register(fakeAdapter);
    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });

    try {
      const now = new Date().toISOString();
      tasks.insertTask({
        id: 'task-tc-1',
        projectId: null,
        title: 'Run checks e2e',
        intent: 'Run checks e2e',
        clarifiedGoal: null,
        workspaceMode: { kind: 'none' },
        workerProfile: 'coding',
        executionMode: 'standard',
        executorId: 'mock',
        status: 'running',
        mergedAt: null,
        reopenedCount: 0,
        upstreamTaskIds: [],
        activeRunId: 'run-tc-1',
        createdAt: now,
        updatedAt: now,
      });

      await runManager.startRun(tasks.getTask('task-tc-1')!, 'run-tc-1');
      for (let i = 0; i < 40; i += 1) {
        if (tasks.getTask('task-tc-1')?.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const delivery = tasks.listTimelineEvents(20).find((e) => e.kind === 'delivery_card' && e.runId === 'run-tc-1');
      expect(delivery).toBeTruthy();
      const tc = delivery?.metadata?.turnChecks as { status: string; checks: Array<{ code: string }> };
      const receipt = delivery?.metadata?.usageReceipt as { cacheHitRatio: number; line: string };
      expect(tc.status).toBe('warn');
      expect(tc.checks.map((c) => c.code)).toContain('unhandled_tool_error');
      expect(receipt.cacheHitRatio).toBe(0.4);
      expect(receipt.line).toContain('mock · mock-model · 1.5k in / 300 out · cache 40% · $0.0021');

      const audits = tx.db
        .prepare('SELECT entry_type FROM run_audit_entries WHERE task_id = ?')
        .all('task-tc-1') as Array<{ entry_type: string }>;
      expect(audits.some((a) => a.entry_type === 'turn_checks')).toBe(true);
    } finally {
      tx.close();
    }
  });
});
