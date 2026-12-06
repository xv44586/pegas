import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SseHub } from '../server/src/api/sse-hub.js';
import { tryHandleV23Routes } from '../server/src/api/routes-v23.js';
import { ContextAssembler } from '../server/src/domain/context-assembler.js';
import { MemoryService } from '../server/src/domain/memory-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SingleProcessScheduler } from '../server/src/scheduler/scheduler.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import type { Task } from '../packages/contracts/src/index.js';

const dirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('V6.1 backend 5 increments', () => {
  it('① SseHub records ops_log ring buffer (max 40) and serves GET /v1/ops/logs', async () => {
    const sse = new SseHub();
    for (let i = 1; i <= 50; i += 1) {
      sse.recordLog('info', 'scheduler', `tick-${i}`, null);
    }
    expect(sse.getRecentLogs(40)).toHaveLength(40);
    expect(sse.getRecentLogs(40)[0]?.summary).toBe('tick-50');

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const handled = await tryHandleV23Routes(req, res, url, {
        sse,
        readJson: async () => ({}),
      });
      if (!handled) { res.writeHead(404); res.end(); }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/v1/ops/logs?limit=10`);
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as { logs: Array<{ summary: string }> };
      expect(body.logs).toHaveLength(10);
      expect(body.logs[0]?.summary).toBe('tick-50');
    } finally {
      server.close();
    }
  });

  it('② ContextAssembler exposes independent projectInstructions (AGENTS.md) breakdown & section', () => {
    const dir = makeTmpDir('pegas-v61-ctx-');
    const repoDir = join(dir, 'repo');
    const memDir = join(dir, 'memory');
    const projDir = join(dir, 'projects');
    const artDir = join(dir, 'artifacts');
    const assembler = new ContextAssembler(memDir, projDir, artDir, new PrivacyMasker());

    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), '# Repo Rules\nAlways run pnpm check before commit.\n', 'utf-8');

    const task: Task = {
      id: 'task-v61-1',
      projectId: null,
      title: 'Test AGENTS.md breakdown',
      intent: 'Verify context breakdown',
      clarifiedGoal: null,
      workspaceMode: { kind: 'directory', targetPath: dir },
      workerProfile: 'general',
      executionMode: 'standard',
      executorId: 'pi',
      status: 'running',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: 'run-1',
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };
    const { context } = assembler.assembleAndFreeze({
      task,
      runId: 'run-1',
      project: { id: 'p1', name: 'demo', description: '', workspacePaths: [{ path: dir, isPrimary: true, access: 'rw', label: 'main' }], createdAt: task.createdAt, updatedAt: task.updatedAt } as any,
      currentDir: repoDir,
    });

    expect(context.tokenBreakdown.projectInstructions).toBeGreaterThan(0);
    expect(context.sections?.projectInstructions).toContain('Always run pnpm check');
  });

  it('③ MemoryService readManual & writeManual perform atomic 64 KiB capped writes', () => {
    const dir = makeTmpDir('pegas-v61-mem-');
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const svc = new MemoryService(new MemoryRepository(tx), join(dir, 'memory'), join(dir, 'projects'));

    expect(svc.readManual().content).toBe('');
    const saved = svc.writeManual('# My Rules\n- Be concise\n');
    expect(saved.ok).toBe(true);
    expect(svc.readManual().content).toBe('# My Rules\n- Be concise\n');

    expect(() => svc.writeManual('x'.repeat(70_000))).toThrow(/64 KiB/);
  });

  it('④ Scheduler enforces until expiry and 3-consecutive-failure auto-pause circuit breaker', async () => {
    const dir = makeTmpDir('pegas-v61-sched-');
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const ops = new OpsRepository(tx);

    // 1) Schedule with expired `until` should disable itself without executing
    tx.db.prepare(`
      INSERT INTO schedules (id, project_id, kind, title, cron_or_run_at, next_run_at, enabled, dispatch_mode, payload_json, created_at)
      VALUES (?, NULL, 'daily_briefing', 'Expired Briefing', '0 9 * * *', '2026-12-06T01:00:00.000Z', 1, 'auto', ?, '2026-12-01T00:00:00.000Z')
    `).run('sched-expired', JSON.stringify({ until: '2026-12-05T00:00:00.000Z' }));

    // 2) Schedule that throws on dispatch should auto-pause after 3 consecutive failures
    tx.db.prepare(`
      INSERT INTO schedules (id, project_id, kind, title, cron_or_run_at, next_run_at, enabled, dispatch_mode, payload_json, created_at)
      VALUES (?, NULL, 'daily_briefing', 'Failing Briefing', '0 9 * * *', '2026-12-06T01:00:00.000Z', 1, 'auto', '{}', '2026-12-01T00:00:00.000Z')
    `).run('sched-failing');

    const failingBriefing = {
      buildDailyBriefing: () => { throw new Error('Simulated briefing failure'); },
    } as unknown as Parameters<typeof SingleProcessScheduler['prototype']['tick']>[0] extends never ? never : any;

    const scheduler = new SingleProcessScheduler(ops, failingBriefing, () => {});
    await scheduler.tick('2026-12-06T02:00:00.000Z');
    await scheduler.tick('2026-12-06T02:01:00.000Z');
    await scheduler.tick('2026-12-06T02:02:00.000Z');

    const all = ops.listSchedules(20);
    const expired = all.find((s) => s.id === 'sched-expired');
    const failing = all.find((s) => s.id === 'sched-failing');

    expect(expired?.enabled).toBe(false);
    expect(failing?.consecutiveFailures).toBe(3);
    expect(failing?.dispatchMode).toBe('off');
  });
});
