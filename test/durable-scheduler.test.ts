import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ReminderScheduleKind, type Task } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { AlwaysOnRuntime } from '../server/src/domain/always-on-runtime.js';
import { BriefingService } from '../server/src/domain/briefing-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { buildWaitingQueue } from '../server/src/domain/waiting-queue.js';
import type { ExecutorEvent } from '../server/src/executor/adapter.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { executeBuiltinTool } from '../server/src/executor/builtin-tools.js';
import { ScheduledRunDispatcher, isQueuedScheduledRun } from '../server/src/scheduler/scheduled-runs.js';
import { SingleProcessScheduler } from '../server/src/scheduler/scheduler.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-schedule-'));
  const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: 'schedule-test' });
  const dbPath = config.dbPath;
  const tx = new TransactionManager(dbPath);
  const masker = new PrivacyMasker();
  const ops = new OpsRepository(tx);
  const inbox = new AlwaysOnRepository(tx);
  const tasks = new TaskRepository(tx, masker);
  const projects = new ProjectRepository(tx);
  const briefing = new BriefingService(projects, tasks, new MemoryRepository(tx, masker), ops);
  const scheduler = new SingleProcessScheduler(ops, briefing, () => undefined, inbox);
  return {
    dir, config, dbPath, tx, ops, inbox, tasks, projects, briefing, scheduler,
    close() {
      scheduler.stop();
      tx.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const justBefore = '2026-03-07T13:59:00.000Z';
const due = '2026-03-07T14:00:00.000Z';
const late = '2026-03-07T14:07:00.000Z';
const tomorrowInNewYork = '2026-03-08T13:00:00.000Z';

function parentTask(projectId: string | null = null): Task {
  return {
    id: 'task-parent', projectId, title: 'Parent', intent: 'Original', clarifiedGoal: null,
    workspaceMode: { kind: 'none' }, workerProfile: 'general', executorId: 'mock', status: 'completed',
    mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], activeRunId: null, createdAt: due, updatedAt: due,
  };
}

function worker(f: ReturnType<typeof fixture>) {
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  executors.register(new MockExecutorAdapter());
  const runManager = new RunManager(f.config, f.projects, f.tasks, f.ops, executors, sse);
  const dispatcher = new ScheduledRunDispatcher(f.ops, f.tasks, f.projects, runManager, sse, () => 'mock');
  const runtime = new AlwaysOnRuntime(f.inbox, {
    async onInboxBatch(batch) {
      for (const event of batch) await dispatcher.dispatch(event);
    },
    onOutboxDeliver: async () => ({}),
  });
  return { sse, executors, runManager, dispatcher, runtime };
}

function recurring(ops: OpsRepository) {
  return ops.createSchedule({
    id: 'sched-ny', kind: 'schedule', title: 'Morning check',
    cronOrRunAt: '0 9 * * *', nextRunAt: due,
    payload: { prompt: 'Check the workspace', timezone: 'America/New_York' }, dispatchMode: 'auto',
  }).id;
}

describe('durable SQLite schedules', () => {
  it('applies waiting and Telegram visibility filters before the schedule limit', () => {
    const f = fixture();
    try {
      const original = f.ops.createSchedule({ id: 'reminder:original', kind: ReminderScheduleKind, title: '未到期的提醒',
        cronOrRunAt: due, nextRunAt: due, dispatchMode: 'auto', payload: { reminderTelegramAccount: 'original-account' } });
      for (let i = 0; i < 50; i++) {
        f.ops.createSchedule({ kind: ReminderScheduleKind, title: '已关闭的提醒', cronOrRunAt: due, nextRunAt: due,
          enabled: false, dispatchMode: 'auto' });
      }
      f.tx.db.prepare('UPDATE schedules SET created_at = ? WHERE id = ?').run('2026-03-01T00:00:00.000Z', original.id);
      expect(f.ops.listSchedules().some(row => row.id === original.id)).toBe(false);
      const queue = (telegramAccount?: string | null) => buildWaitingQueue({ tasks: f.tasks, ops: f.ops, telegramAccount });
      expect(queue().schedules.map(row => row.id)).toEqual([original.id]);
      expect(queue('original-account').schedules.map(row => row.id)).toEqual([original.id]);
      expect(queue('another-account').schedules).toEqual([]);
      expect(queue(null).schedules).toEqual([]);
      expect(f.ops.cancelSchedule(original.id, ReminderScheduleKind, 'another-account')).toBe(false);
      expect(f.ops.cancelSchedule(original.id, ReminderScheduleKind, 'original-account')).toBe(true);
      expect(queue().schedules).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('commits a reminder and its schedule completion together, without starting another Run', async () => {
    const f = fixture();
    try {
      const task = parentTask();
      f.tasks.insertTask(task);
      const schedule = f.ops.createSchedule({ taskId: task.id, kind: ReminderScheduleKind, title: '核对交接清单',
        cronOrRunAt: due, nextRunAt: due, dispatchMode: 'auto', payload: { reminderTelegramAccount: 'approved-owner' } });
      const disable = vi.spyOn(f.ops, 'disableSchedule').mockImplementationOnce(() => { throw new Error('rollback fixture'); });
      expect(await f.scheduler.tick(due)).toBe(0);
      expect(f.inbox.listInboxOutbox()).toEqual([]);
      disable.mockRestore();
      expect(await f.scheduler.tick(late)).toBe(1);
      expect(await f.scheduler.tick(late)).toBe(0);
      expect(f.inbox.listInboxOutbox()).toEqual([expect.objectContaining({ taskId: task.id,
        targetChannel: 'all', dedupeKey: 'timer:' + schedule.id + ':' + due, summaryText: '核对交接清单',
        payload: expect.objectContaining({ reminderTelegramAccount: 'approved-owner' }),
      })]);
      expect(f.tasks.listTasks(10).map(row => row.id)).toEqual([task.id]);
    } finally {
      f.close();
    }
  });

  it('advances cron in its own time zone even when the tick is late', async () => {
    const f = fixture();
    try {
      recurring(f.ops);
      expect(await f.scheduler.tick(justBefore)).toBe(0);
      expect(await f.scheduler.tick(late)).toBe(1);
      expect(f.ops.listSchedules()[0]?.nextRunAt).toBe(tomorrowInNewYork);
      expect(await f.scheduler.tick(late)).toBe(0);
    } finally {
      f.close();
    }
  });

  it('rolls back the Inbox insert if advancing the occurrence fails', async () => {
    const f = fixture();
    try {
      recurring(f.ops);
      f.tx.db.exec(`
        CREATE TRIGGER fail_schedule_advance BEFORE UPDATE OF next_run_at ON schedules
        BEGIN SELECT RAISE(ABORT, 'simulated failure during advancement'); END
      `);
      await f.scheduler.tick(late);
      expect(f.tx.db.prepare('SELECT count(*) AS n FROM event_inbox').get()?.n).toBe(0);
      expect(f.ops.listSchedules()[0]?.nextRunAt).toBe(due);
      f.tx.db.exec('DROP TRIGGER fail_schedule_advance');
      expect(await f.scheduler.tick(late)).toBe(1);
      expect(await f.scheduler.tick(late)).toBe(0);
      expect(f.tx.db.prepare('SELECT count(*) AS n FROM event_inbox').get()?.n).toBe(1);
    } finally {
      f.close();
    }
  });

  it('normalizes ISO one-shots and computes a first occurrence for cron at tool creation', async () => {
    const f = fixture();
    vi.useFakeTimers({ now: new Date(justBefore), toFake: ['Date'] });
    try {
      const ctx = { cwd: f.dir, taskId: null, projectId: null, tx: f.tx };
      const oneShot = await executeBuiltinTool('schedule_reminder', { title: 'Once', cronOrRunAt: '2026-03-07T09:00:00-05:00' }, ctx);
      const periodic = await executeBuiltinTool('schedule_reminder', { title: 'Weekly', cronOrRunAt: '0 9 * * 6', timezone: 'America/New_York' }, ctx);
      const bad = await executeBuiltinTool('schedule_reminder', { title: 'Bad', cronOrRunAt: '99 9 * * *' }, ctx);
      expect(oneShot.ok && periodic.ok).toBe(true);
      expect(bad.ok).toBe(false);
      expect(f.ops.listSchedules().map((row) => row.nextRunAt)).toEqual([due, due]);
      await f.scheduler.tick(late);
      const rows = f.ops.listSchedules();
      expect(rows.find((row) => row.title === 'Once')?.enabled).toBe(false);
      expect(rows.find((row) => row.title === 'Weekly')?.nextRunAt).toBe('2026-03-14T13:00:00.000Z');
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it('carries the source task into the durable timer envelope', async () => {
    const f = fixture();
    try {
      const parent = parentTask();
      f.tasks.insertTask(parent);
      const followUp = f.inbox.scheduleFollowUp({ taskId: parent.id, delaySeconds: 60, prompt: 'Continue the check', priority: 'normal' });
      await f.scheduler.tick(followUp.nextFireAt);
      expect(f.inbox.claimInboxBatch('first')[0]?.taskId).toBe(parent.id);
    } finally {
      f.close();
    }
  });

  it('repairs old cron rows, coalesces missed times, and shares one occurrence across connections', async () => {
    const f = fixture();
    const second = new TransactionManager(f.dbPath);
    try {
      f.ops.createSchedule({
        id: 'old-cron', kind: 'reminder', title: 'Legacy',
        cronOrRunAt: '59 * * * *', nextRunAt: '59 * * * *', dispatchMode: 'auto',
      });
      f.tx.db.prepare('UPDATE schedules SET created_at = ? WHERE id = ?').run('2026-03-01T00:00:00.000Z', 'old-cron');
      const otherScheduler = new SingleProcessScheduler(
        new OpsRepository(second), f.briefing, () => undefined, new AlwaysOnRepository(second),
      );
      expect(await Promise.all([f.scheduler.tick(late), otherScheduler.tick(late)])).toEqual([1, 0]);
      const rows = f.inbox.claimInboxBatch('timer-check');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({ scheduledFor: '2026-03-01T00:59:00.000Z' });
      expect(f.ops.listSchedules()[0]?.nextRunAt).toBe('2026-03-07T14:59:00.000Z');
    } finally {
      second.close();
      f.close();
    }
  });

  it('preserves the occurrence key of an old ISO row without a UTC suffix', async () => {
    const f = fixture();
    try {
      const oldTimestamp = '2026-03-07T14:00:00';
      f.ops.createSchedule({
        id: 'old-iso', kind: 'reminder', title: 'Legacy one-shot',
        cronOrRunAt: oldTimestamp, nextRunAt: oldTimestamp, dispatchMode: 'auto',
      });
      f.inbox.enqueueInbox({
        sourceChannel: 'scheduler', eventType: 'timer_fired', batchKey: 'schedule:old-iso',
        dedupeKey: `timer:old-iso:${oldTimestamp}`,
        payload: { kind: 'timer_fired', scheduleId: 'old-iso', timerKind: 'schedule', prompt: 'Already staged', scheduledFor: oldTimestamp },
      });
      expect(await f.scheduler.tick(justBefore)).toBe(0);
      expect(await f.scheduler.tick(late)).toBe(1);
      expect(f.ops.listSchedules()[0]?.enabled).toBe(false);
      expect(f.tx.db.prepare('SELECT count(*) AS n FROM event_inbox').get()?.n).toBe(1);
    } finally {
      f.close();
    }
  });

  it('stages Daily Briefing once and wakes only after the due transaction commits', async () => {
    const f = fixture();
    const second = new TransactionManager(f.dbPath);
    try {
      f.ops.createSchedule({
        id: 'daily', kind: 'daily_briefing', title: 'Daily', cronOrRunAt: due, nextRunAt: due,
      });
      const afterCommit = vi.fn(() => {
        expect(second.db.prepare("SELECT count(*) AS n FROM outbox_messages WHERE kind = 'briefing_digest'").get()?.n).toBe(1);
      });
      const scheduler = new SingleProcessScheduler(f.ops, f.briefing, (_report, occurrenceId) => {
        f.inbox.enqueueOutbox({
          kind: 'briefing_digest', targetChannel: 'telegram', priority: 'normal',
          taskId: null, runId: null, timelineEventId: null, dedupeKey: occurrenceId,
          summaryText: 'Briefing', payload: { markdown: 'Briefing', actions: [] },
        });
      }, f.inbox, undefined, undefined, afterCommit);
      expect(await scheduler.tick(late)).toBe(1);
      expect(await scheduler.tick(late)).toBe(0);
      expect(afterCommit).toHaveBeenCalledTimes(1);
      expect(f.ops.listSchedules()[0]?.nextRunAt).toBe('2026-03-08T14:00:00.000Z');
    } finally {
      second.close();
      f.close();
    }
  });

  it('routes an API follow-up into a single contextual run across Inbox lease replay', async () => {
    const f = fixture();
    const { sse, executors, runManager, dispatcher, runtime } = worker(f);
    const { server } = createApiServer({
      config: f.config, tx: f.tx, projects: f.projects, tasks: f.tasks, ops: f.ops,
      executors, runManager, sse, alwaysOn: f.inbox,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      f.projects.upsert({
        id: 'project-schedule', name: 'Schedule workspace', description: '', workspacePaths: [],
        worktreeBootstrapCmd: null, defaultExecutor: 'mock', mergePolicy: 'manual',
        allowedConnectionIds: [], archivedAt: null, createdAt: due, updatedAt: due,
      });
      const parent = parentTask('project-schedule');
      f.tasks.insertTask(parent);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No test server address');
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/followups`, {
        method: 'POST',
        headers: { authorization: `Bearer ${f.config.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ taskId: parent.id, delaySeconds: 10, prompt: 'Check after deployment' }),
      });
      expect(response.status).toBe(201);
      const { followUp } = await response.json() as { followUp: { id: string; nextFireAt: string } };
      expect(f.ops.getScheduleTarget(followUp.id)?.dispatchMode).toBe('auto');
      expect(await f.scheduler.tick(followUp.nextFireAt)).toBe(1);
      const [firstClaim] = f.inbox.claimInboxBatch('crashed-worker', 0);
      if (!firstClaim) throw new Error('Test timer did not fire');
      const start = vi.spyOn(runManager, 'startRun');
      await dispatcher.dispatch(firstClaim);
      await vi.waitFor(() => expect(f.tasks.listTasks().some((task) => task.id !== parent.id && task.status === 'completed')).toBe(true));
      expect(await runtime.drainInboxOnce()).toBe(1);
      expect(start).toHaveBeenCalledTimes(1);
      const children = f.tasks.listTasks().filter((task) => task.id !== parent.id);
      expect(children).toHaveLength(1);
      const child = children[0]!;
      expect(child).toMatchObject({ projectId: parent.projectId, upstreamTaskIds: [parent.id], status: 'completed' });
      expect(f.tasks.listRunsByTask(child.id)).toMatchObject([{ id: child.activeRunId, status: 'succeeded' }]);
      expect(f.tasks.getTask(parent.id)?.status).toBe('completed');
      expect(f.tasks.findTaskOriginMessage(child.id)?.sourceChannel).toBe('scheduler');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      f.close();
    }
  });

  it('resumes a persisted queued run and refuses to claim a completed run', async () => {
    const f = fixture();
    try {
      recurring(f.ops);
      expect(await f.scheduler.tick(late)).toBe(1);
      const failBeforeLaunch = new ScheduledRunDispatcher(f.ops, f.tasks, f.projects, {
        startRun: async () => { throw new Error('stopped after task commit'); },
      }, new SseHub(), () => 'mock');
      const [event] = f.inbox.claimInboxBatch('worker-before-restart', 0);
      if (!event) throw new Error('Test timer did not fire');
      await expect(failBeforeLaunch.dispatch(event)).rejects.toThrow('stopped after task commit');

      const reopened = new TransactionManager(f.dbPath);
      const resumedTasks = new TaskRepository(reopened, new PrivacyMasker());
      try {
        const [planned] = resumedTasks.listZombieRuns();
        if (!planned?.taskId) throw new Error('Missing persisted scheduled run');
        expect(isQueuedScheduledRun(planned)).toBe(true);
        const resumed = worker({ ...f, tx: reopened, tasks: resumedTasks, ops: new OpsRepository(reopened) });
        expect(resumedTasks.getTask(planned.taskId)?.status).toBe('queued');
        await resumed.dispatcher.recover(planned);
        await vi.waitFor(() => expect(resumedTasks.getTask(planned.taskId!)?.status).toBe('completed'));
        expect(resumedTasks.listRunsByTask(planned.taskId)).toMatchObject([{ id: planned.id, status: 'succeeded' }]);
        expect(resumedTasks.claimQueuedRun(planned.taskId, planned.id)).toBe(false);
      } finally {
        reopened.close();
      }
    } finally {
      f.close();
    }
  });

  it('leaves a waiting run queued until a background slot is available', async () => {
    const f = fixture();
    const sse = new SseHub();
    const executors = new ExecutorRegistry();
    const runManager = new RunManager({ ...f.config, maxConcurrentWorkers: 1 }, f.projects, f.tasks, f.ops, executors, sse);
    const release = Promise.withResolvers<void>();
    const started: string[] = [];
    executors.register({
      id: 'controlled',
      healthCheck: async () => ({ ok: true }),
      async startRun(request) {
        started.push(request.runId);
        return {
          pgid: process.pid,
          async *events(): AsyncIterable<ExecutorEvent> {
            if (request.runId === 'run-in-slot') await release.promise;
            yield { type: 'completed', summary: 'Done.' };
          },
          steer: async () => undefined, resolveApproval: async () => undefined, cancel: async () => undefined,
        };
      },
    });
    const dispatcher = new ScheduledRunDispatcher(f.ops, f.tasks, f.projects, runManager, sse, () => 'controlled');
    try {
      const holder = { ...parentTask(), status: 'running', executorId: 'controlled', activeRunId: 'run-in-slot' } satisfies Task;
      f.tasks.insertTask(holder);
      await runManager.startRun(holder, 'run-in-slot', undefined, undefined, 'background');
      recurring(f.ops);
      await f.scheduler.tick(late);
      const [event] = f.inbox.claimInboxBatch('queued-test', 0);
      if (!event) throw new Error('Test timer did not fire');
      await dispatcher.dispatch(event);
      await dispatcher.dispatch(event);
      const planned = f.tasks.listZombieRuns().find(isQueuedScheduledRun);
      if (!planned?.taskId) throw new Error('Missing waiting scheduled run');
      expect(f.tasks.getTask(planned.taskId)?.status).toBe('queued');
      expect(runManager.getSlotStatus()).toMatchObject({ activeRegular: 1, queuedBackground: 1, activeHumanEmergency: 0 });
      expect(started).toEqual(['run-in-slot']);
      release.resolve();
      await vi.waitFor(() => expect(f.tasks.getTask(planned.taskId!)?.status).toBe('completed'));
      expect(started).toEqual(['run-in-slot', planned.id]);
    } finally {
      release.resolve();
      await vi.waitFor(() => expect(runManager.activeCount()).toBe(0));
      f.close();
    }
  });

  it('suppresses an old event if its plan was turned off before consumption', async () => {
    const f = fixture();
    try {
      const id = recurring(f.ops);
      await f.scheduler.tick(late);
      f.ops.updateScheduleDispatchMode(id, 'off');
      const { runtime } = worker(f);
      expect(await runtime.drainInboxOnce()).toBe(1);
      expect(f.tasks.listTasks()).toHaveLength(0);
      expect(f.tasks.listZombieRuns()).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  it('consumes a legacy observe event without a task or an observe audit table', async () => {
    const f = fixture();
    try {
      const id = recurring(f.ops);
      await f.scheduler.tick(late);
      f.tx.db.prepare("UPDATE schedules SET dispatch_mode = 'observe' WHERE id = ?").run(id);
      f.tx.db.exec('DROP TABLE observe_audit_logs');
      const { runtime } = worker(f);
      expect(await runtime.drainInboxOnce()).toBe(1);
      expect(f.tasks.listTasks()).toHaveLength(0);
      expect(f.tasks.listZombieRuns()).toHaveLength(0);
      expect(f.tx.db.prepare('SELECT status, attempt_count FROM event_inbox').all()).toEqual([
        { status: 'done', attempt_count: 1 },
      ]);
    } finally {
      f.close();
    }
  });
});
