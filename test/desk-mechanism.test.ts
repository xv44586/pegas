import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../packages/contracts/src/index.js';
import { inheritLoginShellPath, resolveDesktopEndpoint, validateWindowBounds } from '../desktop/src/shell-helpers.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { DeskRunner } from '../server/src/domain/desk-runner.js';
import { DeskWatcher } from '../server/src/domain/desk-watcher.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { RoleProfileLoader } from '../server/src/domain/profile-loader.js';
import { runStage0Router } from '../server/src/domain/router.js';
import type { ExecutorAdapter, ExecutorEvent, ExecutorHandle } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { LocalMcpHub } from '../server/src/mcp/mcp-hub.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { DeskRepository } from '../server/src/storage/repositories/desk-repo.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

describe('Desk (书桌) 7 Acceptance Criteria, Router Implicit Project, RunTool Flush & P2 Desktop Helpers', () => {
  it('passes all 7 Desk acceptance criteria + HTTP CRUD/trigger/promote', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-desk-'));
    const deskDir = join(tmp, 'my-desk');
    const outsideDir = join(tmp, 'outside-secret');
    mkdirSync(deskDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(deskDir, '.secret'), { recursive: true });
    writeFileSync(join(outsideDir, 'DESK.md'), 'Should never be scanned');
    writeFileSync(join(deskDir, '.secret', 'DESK.md'), 'Hidden dir should never be scanned');
    symlinkSync(outsideDir, join(deskDir, 'symlink-escape'));

    const ruleFile = join(deskDir, 'DESK.md');
    writeFileSync(ruleFile, '整理新文件并输出摘要到 _out/report.md', 'utf-8');
    const initialMtime = statSync(ruleFile).mtimeMs;
    const initialBytes = readFileSync(ruleFile, 'utf-8');

    try {
      const config = loadConfig({ PEGAS_HOME: join(tmp, 'home'), PEGAS_API_TOKEN: 'desk-tok', PEGAS_PORT: '0' });
      const tx = new TransactionManager(config.dbPath);
      const masker = new PrivacyMasker();
      const projects = new ProjectRepository(tx);
      const tasks = new TaskRepository(tx, masker);
      const memories = new MemoryRepository(tx, masker);
      const ops = new OpsRepository(tx);
      const alwaysOn = new AlwaysOnRepository(tx);
      const deskRepo = new DeskRepository(tx);
      const profiles = new RoleProfileLoader(config.homeDir);
      const mcpHub = new LocalMcpHub(config.homeDir, memories, tasks);
      const sse = new SseHub();

      let runCalls = 0;
      let nextMode: 'complete_with_writes' | 'in_progress' | 'needs_approval' = 'complete_with_writes';
      const deskAdapter: ExecutorAdapter = {
        id: 'builtin',
        healthCheck: async () => ({ ok: true }),
        startRun: async (req): Promise<ExecutorHandle> => {
          runCalls += 1;
          return {
            pgid: process.pid,
            async *events(): AsyncIterable<ExecutorEvent> {
              if (nextMode === 'needs_approval') {
                yield { type: 'approval_needed', approvalId: 'apr-d1', actionKind: 'system_change', summary: 'exec rm', payloadPreview: 'rm -rf' };
                return;
              }
              if (nextMode === 'complete_with_writes') {
                // Simulate worker writing both _out/report.md and a sibling file (Criterion 2: anti-self-oscillation)
                writeFileSync(join(req.workingDirectory, '_out', 'report.md'), '# Report\n');
                writeFileSync(join(req.workingDirectory, 'processed.txt'), 'ok\n');
                yield { type: 'completed', summary: JSON.stringify({ status: 'completed', note: 'Processed batch 1' }) };
                return;
              }
              yield { type: 'completed', summary: JSON.stringify({ status: 'in_progress', progress: '2/3', note: 'Batch 2 done' }) };
            },
            steer: async () => undefined,
            resolveApproval: async () => undefined,
            cancel: async () => undefined,
          };
        },
      };

      const executors = new ExecutorRegistry();
      executors.register(deskAdapter);
      const deskRunner = new DeskRunner(config, deskRepo, tasks, executors, profiles, sse, alwaysOn, mcpHub);
      const deskWatcher = new DeskWatcher(deskRepo, async (ev) => { await deskRunner.runPatrol(ev); });

      const desk = deskRepo.createDesk({
        name: '论文书桌',
        dir_path: deskDir,
        role_id: 'research',
        rules_filename: 'DESK.md',
        output_dirname: '_out',
        trigger_mode: 'poll',
        interval_min: 31,
        debounce_ms: 4000,
        approval_policy: 'deny_on_prompt',
        dispatch_mode: 'auto',
        enabled: true,
      });

      // Criterion 1 & 2 & 3 & 5: First scan runs once, writes _out + sibling file, ignores .secret & symlink, DESK.md untouched
      expect(await deskWatcher.scanDesk(desk)).toBe(1);
      expect(runCalls).toBe(1);
      expect(statSync(ruleFile).mtimeMs).toBe(initialMtime);
      expect(readFileSync(ruleFile, 'utf-8')).toBe(initialBytes);
      expect(deskRepo.listSnapshots(desk.id).map((s) => s.subdir)).toEqual(['.']);

      // 3 consecutive scans with no changes must short-circuit with 0 LLM calls (Criterion 1 & 2)
      expect(await deskWatcher.scanDesk(desk)).toBe(0);
      expect(await deskWatcher.scanDesk(desk)).toBe(0);
      expect(await deskWatcher.scanDesk(desk)).toBe(0);
      expect(runCalls).toBe(1);

      // Criterion 4: status = 'in_progress' does NOT short-circuit even with 0 file changes
      nextMode = 'in_progress';
      writeFileSync(join(deskDir, 'batch2.txt'), 'new data');
      expect(await deskWatcher.scanDesk(desk)).toBe(1);
      expect(deskRepo.getSnapshot(desk.id, '.')?.status).toBe('in_progress');
      expect(deskRepo.getSnapshot(desk.id, '.')?.progress).toBe('2/3');
      nextMode = 'complete_with_writes';
      expect(await deskWatcher.scanDesk(desk)).toBe(1);
      expect(deskRepo.getSnapshot(desk.id, '.')?.status).toBe('completed');

      // Criterion 6: Startup crash recovery converges stale 'running' -> 'interrupted' + concurrency lock
      const snap = deskRepo.getSnapshot(desk.id, '.')!;
      deskRepo.upsertSnapshot({ ...snap, status: 'running' });
      expect(deskWatcher.start()).toBe(1);
      expect(deskRepo.getSnapshot(desk.id, '.')?.status).toBe('interrupted');
      deskWatcher.stop();
      // Interrupted snapshot must NOT be short-circuited on next scan
      expect(await deskWatcher.scanDesk(desk)).toBe(1);
      expect(deskRepo.getSnapshot(desk.id, '.')?.status).toBe('completed');

      // Criterion 7: deny_on_prompt immediately rejects approval_needed without hanging
      nextMode = 'needs_approval';
      writeFileSync(join(deskDir, 'risky.txt'), 'trigger');
      expect(await deskWatcher.scanDesk(desk)).toBe(1);
      expect(deskRepo.getSnapshot(desk.id, '.')?.status).toBe('failed');
      expect(deskRepo.getSnapshot(desk.id, '.')?.last_note).toContain('deny_on_prompt');

      // HTTP API: GET /v1/desks & POST /v1/desks/:id/promote
      const { server } = createApiServer({ config, tx, projects, tasks, memories, ops, executors, sse, alwaysOn, profiles, mcpHub, deskRepo, deskWatcher, deskRunner });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        const headers = { authorization: 'Bearer desk-tok', 'content-type': 'application/json' };
        const corsNull = await fetch(`http://127.0.0.1:${port}/v1/desks`, { method: 'OPTIONS', headers: { origin: 'null' } });
        expect(corsNull.status).toBe(204);
        expect(corsNull.headers.get('access-control-allow-origin')).toBeNull();
        const corsLocal = await fetch(`http://127.0.0.1:${port}/v1/desks`, { method: 'OPTIONS', headers: { origin: 'http://localhost:4311' } });
        expect(corsLocal.status).toBe(204);
        expect(corsLocal.headers.get('access-control-allow-origin')).toBe('http://localhost:4311');
        const listRes = await (await fetch(`http://127.0.0.1:${port}/v1/desks`, { headers })).json() as { desks: unknown[] };
        expect(listRes.desks).toHaveLength(1);
        const promRes = await fetch(`http://127.0.0.1:${port}/v1/desks/${desk.id}/promote`, { method: 'POST', headers, body: JSON.stringify({ subdir: '.' }) });
        expect(promRes.status).toBe(201);
        const promJson = (await promRes.json()) as { task: { id: string; title: string } };
        expect(promJson.task.title).toContain('书桌升格');
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
        tx.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('routes implicit project mention + feature change to task (not chat) and flushes open tools on budget failure', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-router-flush-'));
    try {
      const config = loadConfig({ PEGAS_HOME: tmp, PEGAS_API_TOKEN: 'rt-tok', PEGAS_PORT: '0', PEGAS_MAX_RUN_STEPS: '2' });
      const tx = new TransactionManager(config.dbPath);
      const masker = new PrivacyMasker();
      const projects = new ProjectRepository(tx);
      const tasks = new TaskRepository(tx, masker);
      const ops = new OpsRepository(tx);
      const sse = new SseHub();

      const now = new Date().toISOString();
      const proj = ProjectSchema.parse({
        id: 'proj-pegas-v2', name: 'pegas-v2', description: 'Personal AI Agent',
        workspacePaths: [{ path: tmp, alias: 'main', isPrimary: true }], worktreeBootstrapCmd: null, defaultExecutor: 'builtin',
        allowedConnectionIds: [], status: 'active', createdAt: now, updatedAt: now,
      });
      projects.upsert(proj);

      // Exact user prompt from screenshot: mentions 'pegas-v2' without '@' + '我想增加项目名称...合并统计'
      const msg = 'pegas-v2的用量统计里，项目维度里我想增加项目名称，快速回复路（chat）单独作为一个维度合并统计';
      const s0 = runStage0Router({ text: msg }, [proj], []);
      expect(s0.matchedProjectId).toBe('proj-pegas-v2');

      const executors = new ExecutorRegistry();
      const sseEvents: unknown[] = [];
      const origBroadcast = sse.broadcast.bind(sse);
      sse.broadcast = (ev) => { sseEvents.push(ev); origBroadcast(ev); };

      // Budget-limit tool adapter: emits tool_start #1 (ends), tool_start #2 (hits limit=2 without emitting tool_end)
      executors.register({
        id: 'builtin',
        healthCheck: async () => ({ ok: true }),
        startRun: async (): Promise<ExecutorHandle> => ({
          pgid: process.pid,
          async *events(): AsyncIterable<ExecutorEvent> {
            yield { type: 'tool_start', callId: 'c1', toolName: 'read_file', argsPreview: 'a.ts' };
            yield { type: 'tool_end', callId: 'c1', ok: true, outputPreview: 'ok' };
            yield { type: 'tool_start', callId: 'c2', toolName: 'edit_file', argsPreview: 'b.ts' };
          },
          steer: async () => undefined, resolveApproval: async () => undefined, cancel: async () => undefined,
        }),
      });

      const runManager = new RunManager(config, projects, tasks, ops, executors, sse);
      const { server } = createApiServer({ config, tx, projects, tasks, ops, executors, runManager, sse });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        const headers = { authorization: 'Bearer rt-tok', 'content-type': 'application/json' };
        const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: 'POST', headers, body: JSON.stringify({ text: msg, mode: 'auto' }),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as { route: string; task: { id: string; projectId: string; workerProfile: string } };
        expect(body.route).toBe('task');
        expect(body.task.projectId).toBe('proj-pegas-v2');
        expect(body.task.workerProfile).toBe('coding');

        await new Promise((r) => setTimeout(r, 120));
        // Verify tool c2 received a closing failed run_tool phase='end' event with budget error message!
        const endC2 = sseEvents.find((e: any) => e.type === 'run_tool' && e.callId === 'c2' && e.phase === 'end') as any;
        expect(endC2).toBeDefined();
        expect(endC2.exitCode).toBe(1);
        expect(JSON.stringify(endC2)).toContain('reached limit');
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
        tx.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validates P2 Electron shell helpers (bounds clamping, endpoint resolution, login PATH)', () => {
    const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];
    expect(validateWindowBounds({ x: 100, y: 100, width: 1200, height: 800 }, displays)).toEqual({ x: 100, y: 100, width: 1200, height: 800 });
    // Off-screen external monitor disconnected -> reset position safely
    expect(validateWindowBounds({ x: 3000, y: 200, width: 1200, height: 800 }, displays)).toEqual({ width: 1200, height: 800 });
    expect(resolveDesktopEndpoint({ PEGAS_REMOTE_URL: 'https://macmini.ts.net/', PEGAS_API_TOKEN: 't1' })).toEqual({
      mode: 'remote', apiBaseUrl: 'https://macmini.ts.net', apiToken: 't1',
    });
    expect(inheritLoginShellPath('linux', { PATH: '/usr/bin' })).toBe('/usr/bin');
  });
});
