import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { executeWorkerHandback } from '../server/src/domain/handback-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { RoleProfileLoader } from '../server/src/domain/profile-loader.js';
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

describe('Scheduling, handback, human-priority slots and profile base tracking', () => {
  it('keeps legacy observe schedules off and retires the audit API without opening dispatch', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-v25-obs-'));
    try {
      const config = loadConfig({ PEGAS_HOME: join(tmp, 'home'), PEGAS_API_TOKEN: 'v25-tok', PEGAS_PORT: '0' });
      const tx = new TransactionManager(config.dbPath);
      const masker = new PrivacyMasker();
      const projects = new ProjectRepository(tx);
      const tasks = new TaskRepository(tx, masker);
      const memories = new MemoryRepository(tx, masker);
      const ops = new OpsRepository(tx);
      const alwaysOn = new AlwaysOnRepository(tx);
      const briefing = new BriefingService(projects, tasks, memories, ops);
      const sse = new SseHub();

      const sched = ops.createSchedule({
        kind: 'schedule',
        title: '夜间仓库健康巡检',
        cronOrRunAt: '0 2 * * *',
        nextRunAt: new Date(Date.now() - 10_000).toISOString(),
        payload: { prompt: '检查所有仓库 CI 状态' },
      });
      tx.db.prepare("UPDATE schedules SET dispatch_mode = 'observe' WHERE id = ?").run(sched.id);
      const originalDue = ops.listSchedules().find((row) => row.id === sched.id)?.nextRunAt;
      tx.db.exec('DROP TABLE observe_audit_logs');

      const executors = new ExecutorRegistry();
      const { server } = createApiServer({ config, tx, projects, tasks, memories, ops, executors, sse, alwaysOn });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        const base = `http://127.0.0.1:${port}`;
        const auth = { authorization: 'Bearer v25-tok' };
        expect((await fetch(`${base}/v1/ops/observe-logs`, { headers: auth })).status).toBe(404);
        const scheduleList = await fetch(`${base}/v1/schedules`, { headers: auth });
        expect(scheduleList.status).toBe(200);
        expect(await scheduleList.json()).toMatchObject({ schedules: [{ id: sched.id, dispatchMode: 'off' }] });
        expect(sched.dispatchMode).toBe('off');
        expect(ops.listSchedules(50, { enabledOnly: true })).toEqual([]);
        const modeUrl = `${base}/v1/schedules/${sched.id}/mode`;
        const setMode = (dispatchMode: string) => fetch(modeUrl, {
          method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ dispatchMode }),
        });
        expect((await setMode('observe')).status).toBe(400);

        const scheduler = new SingleProcessScheduler(ops, briefing, () => undefined, alwaysOn);
        const tickAt = new Date().toISOString();
        expect(ops.listDueSchedules(tickAt)).toEqual([]);
        expect(await scheduler.tick(tickAt)).toBe(0);
        expect(ops.listSchedules()[0]?.nextRunAt).toBe(originalDue);
        expect(alwaysOn.claimInboxBatch('w1')).toHaveLength(0);
        expect((await setMode('auto')).status).toBe(200);
        expect(await scheduler.tick(tickAt)).toBe(1);
        expect(alwaysOn.claimInboxBatch('w1')).toHaveLength(1);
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

  it.each(['registered', 'no ledger', 'legacy marker'] as const)('updates only known old Lead defaults (%s)', (lineage) => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-lead-profile-'));
    try {
      // The shipped Lead template from v2.3.1 through v2.5.
      const previousTemplate = [
        '---', 'id: lead', 'description: 跨领域复杂任务编排者，拆解 plan.md 并调度专业子 Worker 协作（禁止嵌套套娃）',
        'preferredExecutor: auto', 'maxSteps: 30', 'maxDepth: 1',
        'allowedTools: [list_profiles, spawn_worker, read_file, write_file, memory_search, schedule_followup]',
        'mcpServers: [pegas_memory]', '---',
        '你是 Pegas Lead 编排者。将复杂跨领域任务拆解写入 plan.md，仅按需调用专业 Profile 协作（max_depth=1 禁止嵌套），最终汇总清晰交付。',
      ].join('\n');
      const previous = { version: '2.5.0', templates: { 'lead.md': previousTemplate } };
      const stockHome = join(tmp, 'stock');
      const customHome = join(tmp, 'custom');
      const userLine = 'Preserve my review steps and final checklist.';
      const edited = previousTemplate + '\n' + userLine;
      for (const [home, text] of [[stockHome, previousTemplate], [customHome, edited]] as const) {
        if (lineage === 'registered') new RoleProfileLoader(home, previous);
        const profileDir = join(home, 'profiles');
        mkdirSync(profileDir, { recursive: true });
        writeFileSync(join(profileDir, 'lead.md'), text.replaceAll('\n', '\r\n') + '\r\n');
        if (lineage === 'legacy marker') {
          writeFileSync(join(profileDir, '.profile-bases.json'), JSON.stringify({
            lead: { baseVersion: 'legacy', baseHash: 'legacy', baseContent: '' },
          }));
        }
      }

      const stock = new RoleProfileLoader(stockHome);
      expect(stock.load('lead').systemPrompt).toContain('在同一轮执行中依序推进');
      expect(stock.load('lead').systemPrompt).not.toContain('调用专业 Profile');
      expect(stock.listDetailed().find((profile) => profile.id === 'lead')).toMatchObject({
        baseVersion: '2.8.0', latestDefaultVersion: '2.8.0', isCustomized: false, defaultUpdated: false,
      });
      const preserved = new RoleProfileLoader(customHome);
      const custom = preserved.load('lead');
      expect(custom.systemPrompt).toContain(userLine);
      expect(readFileSync(custom.filePath, 'utf8')).toBe(edited.replaceAll('\n', '\r\n') + '\r\n');
      expect(preserved.listDetailed().find((profile) => profile.id === 'lead')).toMatchObject({
        latestDefaultVersion: '2.8.0', isCustomized: true, defaultUpdated: true,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('leaves historical executor settings untouched and does not create them in a new home', () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-role-registry-'));
    try {
      const legacy = join(home, 'adapters.yaml');
      new RoleProfileLoader(home).load('general');
      expect(existsSync(legacy)).toBe(false);

      const contents = Buffer.from('# Local historical settings\r\ndefault: legacy\r\n');
      writeFileSync(legacy, contents);
      new RoleProfileLoader(home).listDetailed();
      expect(readFileSync(legacy)).toEqual(contents);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps enabled schedules live, scopes Bridge calls, and releases a failed Run slot', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-v25-reg-'));
    try {
      const config = loadConfig({ PEGAS_HOME: join(tmp, 'home'), PEGAS_API_TOKEN: 'v25-tok', PEGAS_PORT: '0' });
      const tx = new TransactionManager(config.dbPath);
      const masker = new PrivacyMasker();
      const projects = new ProjectRepository(tx);
      const tasks = new TaskRepository(tx, masker);
      const memories = new MemoryRepository(tx, masker);
      const ops = new OpsRepository(tx);
      const alwaysOn = new AlwaysOnRepository(tx);
      const profiles = new RoleProfileLoader(config.homeDir);
      const briefing = new BriefingService(projects, tasks, memories, ops);
      const sse = new SseHub();

      // Paused and legacy observe rows must not use slots in the due batch.
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      for (let i = 0; i < 25; i += 1) {
        ops.createSchedule({ kind: 'schedule', title: `off-${i}`, cronOrRunAt: '0 * * * *', nextRunAt: pastIso, dispatchMode: 'off' });
        const legacy = ops.createSchedule({ kind: 'schedule', title: `legacy-${i}`, cronOrRunAt: '0 * * * *', nextRunAt: pastIso });
        tx.db.prepare("UPDATE schedules SET dispatch_mode = 'observe' WHERE id = ?").run(legacy.id);
      }
      ops.createSchedule({ kind: 'schedule', title: 'live-auto', cronOrRunAt: '0 * * * *', nextRunAt: pastIso, dispatchMode: 'auto', payload: { prompt: 'Run auto check' } });
      const scheduler = new SingleProcessScheduler(ops, briefing, async () => undefined, alwaysOn);
      expect(await scheduler.tick(new Date().toISOString())).toBe(1);

      const throwingAdapter: ExecutorAdapter = {
        id: 'flaky',
        healthCheck: async () => ({ ok: true }),
        startRun: async () => { throw new Error('boom on startRun'); },
      };
      const executors = new ExecutorRegistry();
      executors.register(throwingAdapter);

      const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, memories, tasks);
      await bridge.start();
      const runManager = new RunManager(config, projects, tasks, ops, executors, sse, undefined, undefined, undefined, undefined, undefined, undefined, alwaysOn, profiles, bridge);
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

      const { server } = createApiServer({ config, tx, projects, tasks, memories, ops, executors, runManager, sse, alwaysOn, profiles });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        const headers = { authorization: 'Bearer v25-tok', 'content-type': 'application/json' };
        // P1-2: nonexistent taskId handback -> 404
        const missingHb = await fetch(`http://127.0.0.1:${port}/v1/tasks/nonexistent/handback`, {
          method: 'POST', headers, body: JSON.stringify({ message: 'hi', reason: 'test' }),
        });
        expect(missingHb.status).toBe(404);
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
