import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { BriefingService } from '../server/src/domain/briefing-service.js';
import { DeskRunner } from '../server/src/domain/desk-runner.js';
import { DeskWatcher } from '../server/src/domain/desk-watcher.js';
import { executeWorkerHandback } from '../server/src/domain/handback-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { RoleProfileLoader } from '../server/src/domain/profile-loader.js';
import type { ExecutorAdapter, ExecutorEvent, ExecutorHandle } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { LocalMcpHub } from '../server/src/mcp/mcp-hub.js';
import { SingleProcessScheduler } from '../server/src/scheduler/scheduler.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { DeskRepository } from '../server/src/storage/repositories/desk-repo.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

function socketRequest(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  capSecret: string,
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
          'x-pegas-cap': capSecret,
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

function makeTask(id: string, title = id): Task {
  const now = new Date().toISOString();
  return {
    id,
    projectId: null,
    title,
    intent: title,
    clarifiedGoal: title,
    workspaceMode: { kind: 'none' },
    workerProfile: 'general',
    executionMode: 'standard',
    executorId: 'gated',
    status: 'running',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: `run-${id}`,
    createdAt: now,
    updatedAt: now,
  };
}

describe('Pegas v2.5 Scheduling & Evolution (observe / handback / 3+1 human slot / profile base tracking / Desk ask_human)', () => {
  it('enforces off / observe / auto dispatch modes for Schedules and Desks + Desk ask_human approval gate', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-v25-obs-'));
    const deskDir = join(tmp, 'desk-obs');
    mkdirSync(deskDir, { recursive: true });
    writeFileSync(join(deskDir, 'DESK.md'), '自动整理新入库资料并生成摘要', 'utf-8');

    try {
      const config = loadConfig({ PEGAS_HOME: join(tmp, 'home'), PEGAS_API_TOKEN: 'v25-tok', PEGAS_PORT: '0' });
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
      const briefing = new BriefingService(projects, tasks, memories, ops);
      const sse = new SseHub();

      // 1. Recurring schedule defaults to 'observe': logs "would accept", does NOT enqueue inbox
      const sched = ops.createSchedule({
        kind: 'schedule',
        title: '夜间仓库健康巡检',
        cronOrRunAt: '0 2 * * *',
        nextRunAt: new Date(Date.now() - 10_000).toISOString(),
        payload: { prompt: '检查所有仓库 CI 状态' },
      });
      expect(sched.dispatchMode).toBe('observe');

      const scheduler = new SingleProcessScheduler(ops, briefing, async () => undefined, alwaysOn);
      const executedInObserve = await scheduler.tick(new Date().toISOString());
      expect(executedInObserve).toBe(0);
      expect(alwaysOn.claimInboxBatch('w1')).toHaveLength(0);
      const schedLogs = ops.listObserveAuditLogs(10, 'schedule');
      expect(schedLogs).toHaveLength(1);
      expect(schedLogs[0]?.decision).toBe('would accept');
      expect(schedLogs[0]?.summary).toContain('夜间仓库健康巡检');

      // 2. Desk defaults to 'observe': hit records "would accept", 0 Worker Runs
      let patrolRuns = 0;
      const approvalAdapter: ExecutorAdapter = {
        id: 'builtin',
        healthCheck: async () => ({ ok: true }),
        startRun: async (): Promise<ExecutorHandle> => {
          patrolRuns += 1;
          return {
            pgid: process.pid,
            async *events(): AsyncIterable<ExecutorEvent> {
              yield {
                type: 'approval_needed',
                approvalId: 'apr-desk-ask-1',
                actionKind: 'external_send',
                summary: 'Send external digest email',
                payloadPreview: 'POST https://mail.example/send',
              };
            },
            steer: async () => undefined,
            resolveApproval: async () => undefined,
            cancel: async () => undefined,
          };
        },
      };
      const executors = new ExecutorRegistry();
      executors.register(approvalAdapter);
      const deskRunner = new DeskRunner(config, deskRepo, tasks, executors, profiles, sse, alwaysOn, mcpHub, 60_000, ops);
      const deskWatcher = new DeskWatcher(
        deskRepo,
        async (ev) => { await deskRunner.runPatrol(ev); },
        120_000,
        (ev) => {
          ops.recordObserveAudit({
            sourceKind: 'desk',
            sourceId: ev.desk.id,
            decision: 'would accept',
            summary: `[observe] Desk "${ev.desk.name}" (${ev.scan.subdir}) would accept`,
            detail: { subdir: ev.scan.subdir },
          });
        },
      );

      const desk = deskRepo.createDesk({
        name: '调研书桌',
        dir_path: deskDir,
        role_id: 'research',
        approval_policy: 'ask_human',
        enabled: true,
      });
      expect(desk.dispatch_mode).toBe('observe');

      const trigObserve = await deskWatcher.triggerNow(desk.id, { force: true });
      expect(trigObserve.ok).toBe(true);
      expect(trigObserve.triggered).toBe(0);
      expect(trigObserve.observed).toBe(1);
      expect(patrolRuns).toBe(0);
      expect(ops.listObserveAuditLogs(10, 'desk')).toHaveLength(1);

      // 3. 'off' mode skips completely without logging observe audit
      deskRepo.updateDesk(desk.id, { dispatch_mode: 'off' });
      const trigOff = await deskWatcher.triggerNow(desk.id, { force: true });
      expect(trigOff.triggered).toBe(0);
      expect(trigOff.observed).toBe(0);
      expect(ops.listObserveAuditLogs(10, 'desk')).toHaveLength(1);

      // 4. Switching to 'auto' with approval_policy='ask_human' parks approval cleanly
      deskRepo.updateDesk(desk.id, { dispatch_mode: 'auto' });
      const trigAuto = await deskWatcher.triggerNow(desk.id, { force: true });
      expect(trigAuto.triggered).toBe(1);
      expect(patrolRuns).toBe(1);
      const pendingApprovals = ops.listPendingApprovals();
      expect(pendingApprovals).toHaveLength(1);
      expect(pendingApprovals[0]?.id).toBe('apr-desk-ask-1');
      expect(deskRepo.getSnapshot(desk.id, '.')?.status).toBe('in_progress');
      expect(deskRepo.getSnapshot(desk.id, '.')?.progress).toBe('waiting_approval');

      // 5. GET /v1/ops/observe-logs returns recorded observe entries
      const { server } = createApiServer({ config, tx, projects, tasks, memories, ops, executors, sse, alwaysOn, profiles, mcpHub, deskRepo, deskWatcher, deskRunner });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/v1/ops/observe-logs`, {
          headers: { authorization: 'Bearer v25-tok' },
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as { logs: Array<{ decision: string }> };
        expect(json.logs.length).toBeGreaterThanOrEqual(2);
        expect(json.logs.every((l) => l.decision === 'would accept')).toBe(true);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
        tx.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces 3 regular slots + 1 human-priority reserved slot and human queue preemption', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-v25-slots-'));
    try {
      const config = loadConfig({ PEGAS_HOME: tmp, PEGAS_API_TOKEN: 'v25-tok', PEGAS_PORT: '0', PEGAS_MAX_WORKERS: '3' });
      const tx = new TransactionManager(config.dbPath);
      const masker = new PrivacyMasker();
      const projects = new ProjectRepository(tx);
      const tasks = new TaskRepository(tx, masker);
      const ops = new OpsRepository(tx);
      const sse = new SseHub();

      const releaseMap = new Map<string, () => void>();
      const startedOrder: string[] = [];
      const gatedAdapter: ExecutorAdapter = {
        id: 'gated',
        healthCheck: async () => ({ ok: true }),
        startRun: async (req): Promise<ExecutorHandle> => {
          const tid = req.taskId ?? req.runId;
          startedOrder.push(tid);
          let finish!: () => void;
          const gate = new Promise<void>((r) => { finish = r; });
          releaseMap.set(tid, finish);
          return {
            pgid: process.pid,
            async *events(): AsyncIterable<ExecutorEvent> {
              await gate;
              yield { type: 'completed', summary: `done ${tid}` };
            },
            steer: async () => undefined,
            resolveApproval: async () => undefined,
            cancel: async () => { finish(); },
          };
        },
      };

      const executors = new ExecutorRegistry();
      executors.register(gatedAdapter);
      const runManager = new RunManager(config, projects, tasks, ops, executors, sse);

      // Occupy all 3 regular slots with background tasks
      for (const id of ['bg-1', 'bg-2', 'bg-3']) {
        const t = makeTask(id);
        tasks.insertTask(t);
        await runManager.startRun(t, `run-${id}`, undefined, undefined, 'background');
      }
      expect(runManager.getSlotStatus()).toEqual({
        maxRegularSlots: 3,
        humanReservedSlots: 1,
        activeRegular: 3,
        activeHumanEmergency: 0,
        queuedHuman: 0,
        queuedBackground: 0,
      });

      // 4th background task must queue (cannot use human emergency slot)
      const bg4 = makeTask('bg-4');
      tasks.insertTask(bg4);
      await runManager.startRun(bg4, 'run-bg-4', undefined, undefined, 'background');
      expect(tasks.getTask('bg-4')?.status).toBe('queued');
      expect(runManager.getSlotStatus().queuedBackground).toBe(1);

      // Human task immediately enters +1 human emergency slot!
      const human1 = makeTask('human-1');
      tasks.insertTask(human1);
      await runManager.startRun(human1, 'run-human-1', undefined, undefined, 'human');
      expect(startedOrder).toContain('human-1');
      expect(runManager.getSlotStatus().activeHumanEmergency).toBe(1);

      // 2nd human task queues ahead of bg-4 and preempts the very next freed regular slot
      const human2 = makeTask('human-2');
      tasks.insertTask(human2);
      await runManager.startRun(human2, 'run-human-2', undefined, undefined, 'human');
      expect(runManager.getSlotStatus().queuedHuman).toBe(1);

      // Release bg-1 -> human-2 MUST start before bg-4!
      releaseMap.get('bg-1')?.();
      await new Promise((r) => setTimeout(r, 80));
      expect(startedOrder.indexOf('human-2')).toBeGreaterThan(-1);
      expect(startedOrder.includes('bg-4')).toBe(false);

      // Release bg-2 -> now bg-4 gets a regular slot
      releaseMap.get('bg-2')?.();
      await new Promise((r) => setTimeout(r, 80));
      expect(startedOrder).toContain('bg-4');

      // Cleanly finish remaining tasks
      for (const fn of releaseMap.values()) fn();
      await new Promise((r) => setTimeout(r, 80));
      expect(runManager.getSlotStatus().activeRegular).toBe(0);
      expect(runManager.getSlotStatus().activeHumanEmergency).toBe(0);
      tx.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports LocalBridge POST /bridge/handback + GET /bridge/poll-steer and HTTP /v1/tasks/:id/handback', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-v25-hb-'));
    try {
      const config = loadConfig({ PEGAS_HOME: tmp, PEGAS_API_TOKEN: 'v25-tok', PEGAS_PORT: '0' });
      const tx = new TransactionManager(config.dbPath);
      const masker = new PrivacyMasker();
      const projects = new ProjectRepository(tx);
      const tasks = new TaskRepository(tx, masker);
      const memories = new MemoryRepository(tx, masker);
      const ops = new OpsRepository(tx);
      const sse = new SseHub();
      const executors = new ExecutorRegistry();
      const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, memories, tasks);
      bridge.setHandlers({
        onHandback: async (input, runId) => executeWorkerHandback({ projects, tasks, ops, sse }, input, runId),
      });
      await bridge.start();

      const origTask = makeTask('task-orig', '重构登录页');
      tasks.insertTask({ ...origTask, status: 'running', activeRunId: 'run-orig' });
      const capPath = bridge.issueCapability('run-orig', null, 'task-orig');
      const cap = JSON.parse(readFileSync(capPath, 'utf-8')) as { secret: string };

      try {
        // Steer polling over Unix socket
        bridge.enqueueSteer('task-orig', '先不要改 CSS');
        const pollRes = await socketRequest(config.bridgeSocketPath, 'GET', '/bridge/poll-steer?taskId=task-orig', cap.secret);
        expect(pollRes.status).toBe(200);
        expect(pollRes.json.items).toEqual(['先不要改 CSS']);
        const pollEmpty = await socketRequest(config.bridgeSocketPath, 'GET', '/bridge/poll-steer?taskId=task-orig', cap.secret);
        expect(pollEmpty.json.items).toEqual([]);

        // Worker handback over Unix socket -> re-routes out-of-scope request into a new Task
        const hbRes = await socketRequest(config.bridgeSocketPath, 'POST', '/bridge/handback', cap.secret, {
          taskId: 'task-orig',
          message: '帮我写一个自动备份脚本',
          reason: 'Out of scope for login page task',
        });
        expect(hbRes.status).toBe(200);
        const result = hbRes.json.result as { handedBack: boolean; route: string; newTask: { id: string; upstreamTaskIds: string[] } };
        expect(result.handedBack).toBe(true);
        expect(result.route).toBe('task');
        expect(result.newTask.upstreamTaskIds).toEqual(['task-orig']);

        // Also verify HTTP /v1/tasks/:id/handback for non-actionable chat message
        const { server } = createApiServer({ config, tx, projects, tasks, memories, ops, executors, sse });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const port = (server.address() as { port: number }).port;
        try {
          const httpHb = await fetch(`http://127.0.0.1:${port}/v1/tasks/task-orig/handback`, {
            method: 'POST',
            headers: { authorization: 'Bearer v25-tok', 'content-type': 'application/json' },
            body: JSON.stringify({ message: '今天天气不错', reason: 'Chit-chat outside coding task' }),
          });
          expect(httpHb.status).toBe(200);
          const httpJson = (await httpHb.json()) as { result: { route: string; reply: string } };
          expect(httpJson.result.route).toBe('chat');
          expect(httpJson.result.reply).toContain('task-orig');
        } finally {
          await new Promise<void>((r) => server.close(() => r()));
        }
      } finally {
        await bridge.close();
        tx.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('tracks built-in Profile base versions: auto-upgrades unmodified, flags Default updated + diff on customized, and resolves keep/adopt', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-v25-prof-'));
    try {
      const v24Templates = {
        'general.md': '---\nid: general\ndescription: General v2.4\npreferredExecutor: auto\nmaxSteps: 20\nmaxDepth: 0\nallowedTools: [read_file]\nmcpServers: [pegas_memory]\n---\nGeneral v2.4 prompt.',
        'coding.md': '---\nid: coding\ndescription: Coding v2.4\npreferredExecutor: auto\nmaxSteps: 30\nmaxDepth: 0\nallowedTools: [read_file, edit_file]\nmcpServers: [pegas_memory]\n---\nCoding v2.4 prompt.',
      };
      const loader24 = new RoleProfileLoader(tmp, { version: '2.4.0', templates: v24Templates });
      // User customizes coding.md while leaving general.md untouched
      const customCoding = '---\nid: coding\ndescription: My Custom Coding\npreferredExecutor: auto\nmaxSteps: 40\nmaxDepth: 0\nallowedTools: [read_file, edit_file, run_shell]\nmcpServers: [pegas_memory]\n---\nAlways write TypeScript strict tests.';
      const saved = loader24.saveOverride('coding', customCoding);
      expect(saved.isCustomized).toBe(true);
      expect(saved.defaultUpdated).toBe(false);
      expect(saved.baseVersion).toBe('2.4.0');

      // Now upgrade built-in templates to v2.5.0
      const v25Templates = {
        'general.md': '---\nid: general\ndescription: General v2.5\npreferredExecutor: auto\nmaxSteps: 22\nmaxDepth: 0\nallowedTools: [read_file, memory_search]\nmcpServers: [pegas_memory]\n---\nGeneral v2.5 upgraded prompt.',
        'coding.md': '---\nid: coding\ndescription: Coding v2.5\npreferredExecutor: auto\nmaxSteps: 35\nmaxDepth: 0\nallowedTools: [read_file, edit_file, run_shell]\nmcpServers: [pegas_memory]\n---\nCoding v2.5 upgraded prompt with guardrails.',
      };
      const loader25 = new RoleProfileLoader(tmp, { version: '2.5.0', templates: v25Templates });
      const list = loader25.listDetailed();

      // Untouched general.md auto-followed v2.5.0
      const general = list.find((p) => p.id === 'general')!;
      expect(general.baseVersion).toBe('2.5.0');
      expect(general.isCustomized).toBe(false);
      expect(general.defaultUpdated).toBe(false);
      expect(general.content).toContain('General v2.5 upgraded prompt.');

      // Customized coding.md preserved user edits and flagged Default updated + diff
      const coding = list.find((p) => p.id === 'coding')!;
      expect(coding.baseVersion).toBe('2.4.0');
      expect(coding.latestDefaultVersion).toBe('2.5.0');
      expect(coding.isCustomized).toBe(true);
      expect(coding.defaultUpdated).toBe(true);
      expect(coding.content).toContain('Always write TypeScript strict tests.');
      expect(coding.diffLines.some((d) => d.kind === 'add' && d.text.includes('Coding v2.5 upgraded prompt'))).toBe(true);

      // Resolve with keep_user -> keeps custom text, advances baseVersion to 2.5.0, clears defaultUpdated
      const kept = loader25.resolveDefaultUpdate('coding', 'keep_user')!;
      expect(kept.defaultUpdated).toBe(false);
      expect(kept.isCustomized).toBe(true);
      expect(kept.baseVersion).toBe('2.5.0');
      expect(kept.content).toContain('Always write TypeScript strict tests.');

      // Resolve with adopt_default -> replaces with v2.5.0 default, clears isCustomized
      const adopted = loader25.resolveDefaultUpdate('coding', 'adopt_default')!;
      expect(adopted.defaultUpdated).toBe(false);
      expect(adopted.isCustomized).toBe(false);
      expect(adopted.content).toContain('Coding v2.5 upgraded prompt with guardrails.');

      // P1-7: Reject path-traversal profile ID & recover broken frontmatter built-in via adopt_default
      expect(() => loader25.saveOverride('../coding', customCoding)).toThrow(/Invalid profile ID/);
      writeFileSync(join(loader25.profilesDir, 'coding.md'), 'broken frontmatter without yaml', 'utf-8');
      const brokenEntry = loader25.listDetailed().find((p) => p.id === 'coding');
      expect(brokenEntry?.defaultUpdated).toBe(true);
      const recovered = loader25.resolveDefaultUpdate('coding', 'adopt_default')!;
      expect(recovered.defaultUpdated).toBe(false);
      expect(recovered.content).toContain('Coding v2.5 upgraded prompt');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('guards P0/P1 regressions: Desk ask_human no-spam + full resume CWD/rules, off-schedule non-starvation, Bridge task-scope 403, and RunManager error cleanup', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-v25-reg-'));
    const deskDir = join(tmp, 'desk-ask');
    mkdirSync(deskDir, { recursive: true });
    writeFileSync(join(deskDir, 'DESK.md'), '生成周报到 _out/weekly.md', 'utf-8');

    try {
      const config = loadConfig({ PEGAS_HOME: join(tmp, 'home'), PEGAS_API_TOKEN: 'v25-tok', PEGAS_PORT: '0' });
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
      const briefing = new BriefingService(projects, tasks, memories, ops);
      const sse = new SseHub();

      // P0-3: 25 past-due 'off' schedules MUST NOT starve an 'auto' schedule
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      for (let i = 0; i < 25; i += 1) {
        ops.createSchedule({ kind: 'schedule', title: `off-${i}`, cronOrRunAt: '0 * * * *', nextRunAt: pastIso, dispatchMode: 'off' });
      }
      ops.createSchedule({ kind: 'schedule', title: 'live-auto', cronOrRunAt: '0 * * * *', nextRunAt: pastIso, dispatchMode: 'auto', payload: { prompt: 'Run auto check' } });
      const scheduler = new SingleProcessScheduler(ops, briefing, async () => undefined, alwaysOn);
      expect(await scheduler.tick(new Date().toISOString())).toBe(1);

      // P0-1 & P0-2: Desk ask_human must NOT re-trigger while waiting_approval, and resume preserves CWD + DESK.md rules
      let patrolCount = 0;
      const resumedDirs: string[] = [];
      const resumedBriefs: string[] = [];
      const adapter: ExecutorAdapter = {
        id: 'builtin',
        healthCheck: async () => ({ ok: true }),
        startRun: async (req): Promise<ExecutorHandle> => {
          if (req.taskId === null) {
            patrolCount += 1;
            return {
              pgid: process.pid,
              async *events(): AsyncIterable<ExecutorEvent> {
                yield { type: 'approval_needed', approvalId: 'apr-reg-1', actionKind: 'external_send', summary: 'Publish report', payloadPreview: 'POST /publish' };
              },
              steer: async () => undefined, resolveApproval: async () => undefined, cancel: async () => undefined,
            };
          }
          resumedDirs.push(req.workingDirectory);
          resumedBriefs.push(req.context.taskBrief);
          return {
            pgid: process.pid,
            async *events(): AsyncIterable<ExecutorEvent> {
              yield { type: 'completed', summary: 'Resumed Desk task done' };
            },
            steer: async () => undefined, resolveApproval: async () => undefined, cancel: async () => undefined,
          };
        },
      };
      const throwingAdapter: ExecutorAdapter = {
        id: 'flaky',
        healthCheck: async () => ({ ok: true }),
        startRun: async () => { throw new Error('boom on startRun'); },
      };
      const executors = new ExecutorRegistry();
      executors.register(adapter);
      executors.register(throwingAdapter);

      const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, memories, tasks);
      await bridge.start();
      const runManager = new RunManager(config, projects, tasks, ops, executors, sse, undefined, undefined, undefined, undefined, undefined, undefined, alwaysOn, profiles, bridge);
      const deskRunner = new DeskRunner(config, deskRepo, tasks, executors, profiles, sse, alwaysOn, mcpHub, 60_000, ops);
      const deskWatcher = new DeskWatcher(deskRepo, async (ev) => { await deskRunner.runPatrol(ev); });

      const desk = deskRepo.createDesk({ name: '周报书桌', dir_path: deskDir, role_id: 'general', approval_policy: 'ask_human', dispatch_mode: 'auto', enabled: true });
      expect(await deskWatcher.scanDesk(desk)).toBe(1);
      // Subsequent scans while waiting_approval MUST short-circuit (0 re-triggers!)
      expect(await deskWatcher.scanDesk(desk)).toBe(0);
      expect(await deskWatcher.scanDesk(desk)).toBe(0);
      expect(patrolCount).toBe(1);

      // P0-4: Throwing startRun marks task failed and releases slot cleanly
      const flakyTask = { ...makeTask('task-flaky', 'Flaky'), executorId: 'flaky' };
      tasks.insertTask(flakyTask);
      await runManager.startRun(flakyTask, 'run-flaky');
      expect(tasks.getTask('task-flaky')?.status).toBe('failed');
      expect(runManager.getSlotStatus().activeRegular).toBe(0);

      // P1-1: Bridge enforces taskId scope (403) and malformed JSON (400)
      tasks.insertTask({ ...makeTask('task-owned'), status: 'running', activeRunId: 'run-scope' });
      const capFile = bridge.issueCapability('run-scope', null, 'task-owned');
      const cap = JSON.parse(readFileSync(capFile, 'utf-8')) as { secret: string };
      const crossSteer = await socketRequest(config.bridgeSocketPath, 'GET', '/bridge/poll-steer?taskId=task-other', cap.secret);
      expect(crossSteer.status).toBe(403);
      const crossHb = await socketRequest(config.bridgeSocketPath, 'POST', '/bridge/handback', cap.secret, {
        taskId: 'task-other', message: 'hi', reason: 'forge',
      });
      expect(crossHb.status).toBe(403);
      const onScheduleFollowUp = vi.fn();
      bridge.setHandlers({ onScheduleFollowUp });
      const crossFollowUp = await socketRequest(config.bridgeSocketPath, 'POST', '/bridge/schedule-followup', cap.secret, {
        taskId: 'task-other', delaySeconds: 60, prompt: 'Check the task',
      });
      expect(crossFollowUp.status).toBe(403);
      expect(onScheduleFollowUp).not.toHaveBeenCalled();
      const ownFollowUp = await socketRequest(config.bridgeSocketPath, 'POST', '/bridge/schedule-followup', cap.secret, {
        delaySeconds: 60, prompt: 'Check the task',
      });
      expect(ownFollowUp.status).toBe(200);
      expect(onScheduleFollowUp).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-owned' }), 'run-scope');

      // Resolve Desk approval via HTTP -> resumes in deskDir with DESK.md rules and updates snapshot!
      const { server } = createApiServer({ config, tx, projects, tasks, memories, ops, executors, runManager, sse, alwaysOn, profiles, mcpHub, deskRepo, deskWatcher, deskRunner });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        const headers = { authorization: 'Bearer v25-tok', 'content-type': 'application/json' };
        // P1-2: nonexistent taskId handback -> 404
        const missingHb = await fetch(`http://127.0.0.1:${port}/v1/tasks/nonexistent/handback`, {
          method: 'POST', headers, body: JSON.stringify({ message: 'hi', reason: 'test' }),
        });
        expect(missingHb.status).toBe(404);

        const res = await fetch(`http://127.0.0.1:${port}/v1/approvals/apr-reg-1/resolve`, {
          method: 'POST', headers, body: JSON.stringify({ decision: 'approved', note: 'proceed' }),
        });
        expect(res.status).toBe(200);
        await new Promise((r) => setTimeout(r, 100));
        expect(resumedDirs[0]).toBe(deskDir);
        expect(resumedBriefs[0]).toContain('生成周报到 _out/weekly.md');
        expect(deskRepo.getSnapshot(desk.id, '.')?.status).toBe('completed');
        expect(deskRepo.getSnapshot(desk.id, '.')?.progress).toBe('approved_resumed');
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
        await bridge.close();
        tx.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
