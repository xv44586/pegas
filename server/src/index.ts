import { readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig } from './config.js';
import { createApiServer } from './api/server.js';
import { SseHub } from './api/sse-hub.js';
import { LocalBridgeServer } from './bridge/local-bridge.js';
import { TelegramBotChannel } from './channels/telegram/bot.js';
import { AlwaysOnRuntime } from './domain/always-on-runtime.js';
import { createDefaultAutoGuardClassifier } from './domain/auto-guard.js';
import { BriefingService } from './domain/briefing-service.js';
import { ContextAssembler } from './domain/context-assembler.js';
import { MemoryService } from './domain/memory-service.js';
import { PrivacyMasker } from './domain/privacy-masker.js';
import { RoleProfileLoader } from './domain/profile-loader.js';
import { SearchAndUsageService } from './domain/search-and-usage.js';
import { SettingsService } from './domain/settings-service.js';
import { TaskWatchdog } from './domain/task-watchdog.js';
import { BuiltinAgentAdapter } from './executor/adapters/builtin-agent-adapter.js';
import { createClaudeCodeAdapter } from './executor/adapters/claude-code-adapter.js';
import { createCodexAdapter } from './executor/adapters/codex-adapter.js';
import { createDshAdapter } from './executor/adapters/dsh-adapter.js';
import { MockExecutorAdapter } from './executor/adapters/mock-adapter.js';
import { createPiAdapter } from './executor/adapters/pi-adapter.js';
import { SleepGuard } from './executor/caffeinate.js';
import { PortAllocator } from './executor/port-allocator.js';
import { ExecutorRegistry } from './executor/registry.js';
import { RunManager } from './executor/run-manager.js';
import { WorktreeManager } from './executor/worktree-manager.js';
import { LocalMcpHub } from './mcp/mcp-hub.js';
import { SingleProcessScheduler } from './scheduler/scheduler.js';
import { isQueuedScheduledRun, ScheduledRunDispatcher } from './scheduler/scheduled-runs.js';
import { TransactionManager } from './storage/db.js';
import { DeskRunner } from './domain/desk-runner.js';
import { DeskWatcher } from './domain/desk-watcher.js';
import { executeWorkerHandback } from './domain/handback-service.js';
import { AlwaysOnRepository } from './storage/repositories/always-on-repo.js';
import { DeskRepository } from './storage/repositories/desk-repo.js';
import { FeedbackRepository } from './storage/repositories/feedback-repo.js';
import { MemoryRepository } from './storage/repositories/memory-repo.js';
import { OpsRepository } from './storage/repositories/ops-repo.js';
import { ProjectRepository } from './storage/repositories/project-repo.js';
import { TaskRepository } from './storage/repositories/task-repo.js';

function getReleaseState(homeDir: string): { releaseId: string | null; staged: boolean; activate?: () => void } {
  let releaseId: string | null = null;
  try {
    const manifest = JSON.parse(readFileSync(new URL('../../pegas-release.json', import.meta.url), 'utf-8')) as { id?: string };
    releaseId = typeof manifest.id === 'string' ? manifest.id : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (releaseId && realpathSync(join(homeDir, 'runtime', 'current')) !== realpathSync(new URL('../../', import.meta.url))) {
    throw new Error('Only the current managed release may open this data directory.');
  }
  const stage = join(homeDir, 'runtime', '.staged-release');
  try {
    const marker = JSON.parse(readFileSync(stage, 'utf-8')) as { id?: string };
    if (!releaseId || marker.id !== releaseId) throw new Error('This release does not own the staged data directory.');
    const pending = `${stage}.${randomUUID()}`;
    writeFileSync(pending, JSON.stringify({ id: releaseId, pid: process.pid }), { flag: 'wx', mode: 0o600 });
    renameSync(pending, stage);
    return {
      releaseId, staged: true,
      activate: () => {
        const claim = JSON.parse(readFileSync(stage, 'utf-8')) as { id?: string; pid?: number };
        if (claim.id !== releaseId || claim.pid !== process.pid) throw new Error('Stage no longer belongs to this instance.');
        unlinkSync(stage);
      },
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { releaseId, staged: false };
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir);
  await bridge.start();
  let db: TransactionManager | undefined;
  try {
    const release = getReleaseState(config.homeDir);
    db = new TransactionManager(config.dbPath);
    await startService(config, db, bridge, release);
  } catch (err) {
    db?.close();
    await bridge.close();
    throw err;
  }
}

async function startService(
  config: ReturnType<typeof loadConfig>, tx: TransactionManager, bridge: LocalBridgeServer,
  release: ReturnType<typeof getReleaseState>,
): Promise<void> {
  const masker = new PrivacyMasker();
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, masker);
  const memories = new MemoryRepository(tx);
  const ops = new OpsRepository(tx);
  const alwaysOn = new AlwaysOnRepository(tx);
  const feedbackRepo = new FeedbackRepository(tx);
  const profiles = new RoleProfileLoader(config.homeDir);
  const memoryService = new MemoryService(memories, masker, config.memoryDir, config.projectsDir);
  const startupSweep = memoryService.sweepExpiredAndRefresh();
  if (startupSweep.archivedCount > 0) {
    console.log(`[pegas-v2] archived ${startupSweep.archivedCount} expired memories on startup.`);
  }
  const contextAssembler = new ContextAssembler(config.memoryDir, config.projectsDir, config.artifactsDir, masker);
  const settings = new SettingsService(ops);
  const briefing = new BriefingService(projects, tasks, memories, ops, feedbackRepo);
  const searchAndUsage = new SearchAndUsageService(tx);
  const sse = new SseHub();
  const mcpHub = new LocalMcpHub(config.homeDir, memories, tasks, searchAndUsage);
  mcpHub.buildCapabilityInstructions();

  bridge.setRepositories(memories, tasks);

  const outstandingRuns = tasks.listZombieRuns();
  const queuedResumedRuns = outstandingRuns.filter((z) => z.status === 'queued' && z.triggerKind === 'resume_child');
  for (const zombie of outstandingRuns) {
    if (isQueuedScheduledRun(zombie)) continue;
    if (zombie.status === 'queued' && zombie.triggerKind === 'resume_child') continue;
    if (zombie.pgid && zombie.pgid !== process.pid) {
      try {
        process.kill(-zombie.pgid, 'SIGTERM');
      } catch {
        // Already exited
      }
    }
    tasks.markRunFailed(zombie.id, 'Interrupted by server restart or sleep; ready to retry.');
  }

  for (const orphan of tasks.listOrphanActiveTasks()) {
    const message = 'Interrupted by server restart before run persisted; ready to retry.';
    if (!orphan.activeRunId) {
      tasks.markRunFailed(`run-${randomUUID()}`, message, { ...orphan, taskId: orphan.id, expectedActiveRunId: null });
      continue;
    }
    tx.run(() => {
      tasks.updateTaskStatus(orphan.id, 'failed');
      tasks.insertTimelineEvent({
        id: `ev-orphan-${randomUUID().slice(0, 8)}`,
        taskId: orphan.id,
        runId: null,
        sourceChannel: 'scheduler',
        externalMessageId: null,
        kind: 'run_failed',
        content: message,
        steerConsumedByRunId: null,
        metadata: { orphanRecovery: true, interruptedRunId: orphan.activeRunId },
        createdAt: new Date().toISOString(),
      });
    });
  }

  const executors = new ExecutorRegistry();
  executors.register(
    new BuiltinAgentAdapter(settings, memories, tx, memoryService, alwaysOn, createDefaultAutoGuardClassifier(settings)),
  );
  executors.register(new MockExecutorAdapter());
  executors.register(createDshAdapter());
  executors.register(createPiAdapter());
  executors.register(createClaudeCodeAdapter());
  executors.register(createCodexAdapter());

  let tgBot: TelegramBotChannel | null = null;
  const reloadTelegramBot = () => {
    if (tgBot) {
      tgBot.stop();
      tgBot = null;
    }
    const tgCfg = settings.getTelegramStored();
    const chatId = Number(tgCfg.allowedUserId || '0');
    if (tgCfg.enabled && tgCfg.botToken && chatId > 0) {
      tgBot = new TelegramBotChannel(tgCfg.botToken, chatId, ops, config.inboxFilesDir, { startHour: 23, endHour: 8 }, { proxyUrl: tgCfg.proxyUrl, apiBaseUrl: tgCfg.apiBaseUrl });
      tgBot.startPolling(async (update) => {
        const message = update.message;
        const text = message?.text?.trim() ?? message?.caption?.trim();
        if (!text || !message || !tgBot) return;
        const repliedMessageId = message.reply_to_message?.message_id;
        const replyToTaskId = repliedMessageId === undefined ? null : (
          tasks.findTaskIdByExternalMessage('telegram', String(repliedMessageId))
          ?? alwaysOn.findTaskIdByExternalMessage(String(repliedMessageId))
        );
        const localHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
        const response = await fetch(`http://${localHost}:${config.port}/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            text, mode: 'auto', sourceChannel: 'telegram', externalMessageId: String(message.message_id),
            dedupeKey: `tg:${update.update_id}`, replyToTaskId,
          }),
        });
        if (!response.ok) throw new Error(`Telegram message routing failed (${response.status}).`);
        const result = await response.json() as {
          route: 'chat' | 'task';
          reply?: string | null;
          task?: { id: string; title: string } | null;
          originEventId?: string;
          replyEventId?: string;
        };
        const reply = result.reply ?? (result.task ? `已派发到任务「${result.task.title}」（${result.task.id}）。` : '消息已处理。');
        const sentMessageId = await tgBot.sendText(reply);
        if (result.replyEventId) tasks.updateTimelineExternalMessage(result.replyEventId, String(sentMessageId));
        if (result.task?.id) alwaysOn.recordSentExternalReply(result.task.id, String(sentMessageId), reply);
      });
      console.log('[pegas-v2] Telegram channel active (long-polling started).');
    }
  };
  const ports = new PortAllocator();
  const worktrees = new WorktreeManager(config.worktreesDir);
  const sleepGuard = new SleepGuard();

  const watchdog = new TaskWatchdog({ tasks, sse, masker, alwaysOn, ops });

  const runManager = new RunManager(
    config, projects, tasks, ops, executors, sse, contextAssembler, ports, worktrees, sleepGuard, settings,
    (kind, text) => {
      const tgCfg = settings.getTelegramStored();
      if (!tgBot || !tgCfg.enabled) return;
      if (kind === 'approval' && tgCfg.notifyApproval) void tgBot.sendText(text, { urgent: true }).catch(() => undefined);
      if (kind === 'delivery' && tgCfg.notifyDelivery) void tgBot.sendText(text).catch(() => undefined);
    },
    alwaysOn, profiles, bridge, watchdog,
  );
  bridge.setHandlers({
    onHandback: async (input, runId) => executeWorkerHandback({ projects, tasks, ops, settings, executors, runManager, sse }, input, runId),
    onScheduleFollowUp: (input) => alwaysOn.scheduleFollowUp(input),
  });

  const scheduledRuns = new ScheduledRunDispatcher(ops, tasks, projects, runManager, sse, () => settings.getStored().defaultExecutor || 'builtin');
  let recoveredQueuedRuns = false;
  const recoverQueuedRuns = () => {
    if (recoveredQueuedRuns) return;
    recoveredQueuedRuns = true;
    for (const run of outstandingRuns.filter(isQueuedScheduledRun)) {
      void scheduledRuns.recover(run).catch((err: unknown) => console.error(`[pegas-scheduler] recovery failed for ${run.id}:`, err));
    }
    for (const run of queuedResumedRuns) {
      if (!run.taskId) continue;
      const task = tasks.getTask(run.taskId);
      if (!task) continue;
      const payload = ops.getKv<{
        kind?: 'approval' | 'budget';
        resumeNote?: string;
        maxToolSteps?: number;
        resumeFromRunId?: string | null;
        grantedDirs?: string[];
        resumeSessionRef?: string | null;
        parentRunId?: string | null;
        triggerInstruction?: string | null;
      }>(`resume.payload.${run.id}`);
      if (!payload?.resumeNote || task.status !== 'queued' || task.activeRunId !== run.id) {
        ops.inTransaction(() => {
          ops.deleteKv(`resume.payload.${run.id}`);
          tasks.markRunFailed(run.id, 'Continuation is missing parameters or is no longer current; ready to retry.');
        });
        continue;
      }
      void runManager.startRun(task, run.id, payload.resumeNote, undefined, 'human', {
        durableQueue: true,
        maxToolSteps: payload.maxToolSteps,
        resumeFromRunId: payload.resumeFromRunId ?? payload.parentRunId ?? run.parentRunId ?? undefined,
        grantedDirs: payload.grantedDirs && payload.grantedDirs.length > 0 ? payload.grantedDirs : undefined,
        resumeSessionRef: payload.resumeSessionRef ?? run.executorSessionRef,
        parentRunId: payload.parentRunId ?? run.parentRunId,
        triggerKind: 'resume_child',
        triggerInstruction: payload.triggerInstruction ?? run.triggerInstruction,
      }).catch((err: unknown) => console.error(`[pegas-resume] recovery failed for ${run.id}:`, err));
    }
  };

  const alwaysOnRuntime = new AlwaysOnRuntime(alwaysOn, {
    onInboxBatch: async (batch) => {
      for (const ev of batch) {
        if (ev.payload.kind === 'timer_fired') {
          await scheduledRuns.dispatch(ev);
          continue;
        }
        if (ev.payload.kind !== 'user_message') continue;
        const prompt = ev.payload.text.trim();
        if (!prompt) continue;
        const taskId = `task-${randomUUID().slice(0, 8)}`;
        const runId = `run-${randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        const taskRec = {
          id: taskId, projectId: null, title: prompt.slice(0, 60),
          intent: prompt, clarifiedGoal: prompt, workspaceMode: { kind: 'none' as const },
          workerProfile: 'general' as const, executionMode: 'standard' as const,
          executorId: settings.getStored().defaultExecutor || 'builtin',
          status: 'running' as const, mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
          activeRunId: runId, createdAt: now, updatedAt: now,
        };
        const originEventId = `ev-${randomUUID().slice(0, 8)}`;
        tx.run(() => {
          tasks.insertTask(taskRec);
          tasks.insertTimelineEvent({
            id: originEventId, taskId, runId: null, sourceChannel: ev.sourceChannel === 'telegram' ? 'telegram' : 'web',
            externalMessageId: ev.dedupeKey, kind: 'user_message', content: prompt,
            steerConsumedByRunId: null, metadata: { inboxId: ev.id, taskOrigin: true }, createdAt: now,
          });
        });
        sse.broadcast({ type: 'timeline_updated', eventId: originEventId, taskId });
        sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
        void runManager.startRun(taskRec, runId);
      }
    },
    onOutboxDeliver: async (msg) => {
      const tgCfg = settings.getTelegramStored();
      if ((msg.targetChannel === 'telegram' || msg.targetChannel === 'all') && tgBot && tgCfg.enabled) {
        const allowApproval = msg.kind === 'approval_request' && tgCfg.notifyApproval;
        const allowDelivery = msg.kind === 'delivery_card' && tgCfg.notifyDelivery;
        const allowOther = msg.kind === 'briefing_digest' ? tgCfg.notifyBriefing : msg.kind !== 'approval_request' && msg.kind !== 'delivery_card';
        if (allowApproval || allowDelivery || allowOther) {
          const messageId = await tgBot.sendText(msg.summaryText, { urgent: msg.priority === 'urgent' });
          return { externalId: String(messageId) };
        }
      }
      return { externalId: `web-${Date.now()}` };
    },
  });

  const scheduler = new SingleProcessScheduler(ops, briefing, (report, occurrenceId) => {
    const tgCfg = settings.getTelegramStored();
    if (tgBot && tgCfg.enabled && tgCfg.notifyBriefing) {
      const text = `Pegas 每日简报 (${report.generatedAt.slice(0, 10)})：进行中 ${report.runningCount} · 等待我 ${report.waitingCount} · 昨日费用 $${report.yesterdaySpendUsd.toFixed(4)}`;
      alwaysOn.enqueueOutbox({
        kind: 'briefing_digest', targetChannel: 'telegram', priority: 'normal',
        taskId: null, runId: null, timelineEventId: null, dedupeKey: occurrenceId,
        summaryText: text, payload: { markdown: text, actions: [] },
      });
    }
  }, alwaysOn, memoryService, undefined, () => alwaysOnRuntime.wake());

  const deskRepo = new DeskRepository(tx);
  const deskRunner = new DeskRunner(config, deskRepo, tasks, executors, profiles, sse, alwaysOn, mcpHub, 5 * 60_000, ops);
  const deskWatcher = new DeskWatcher(
    deskRepo,
    async (ev) => { await deskRunner.runPatrol(ev); },
    120_000,
    (ev) => {
      ops.recordObserveAudit({
        sourceKind: 'desk',
        sourceId: ev.desk.id,
        decision: 'would accept',
        summary: `[observe] Desk "${ev.desk.name}" (${ev.scan.subdir}) matched — would accept (+${ev.diff.added.length}/~${ev.diff.modified.length}/-${ev.diff.removed.length})`,
        detail: { deskId: ev.desk.id, subdir: ev.scan.subdir, diff: ev.diff, ruleHash: ev.scan.ruleHash },
      });
    },
  );

  const stopBackground = () => {
    watchdog.stop();
    deskWatcher.stop();
    alwaysOnRuntime.stop();
    scheduler.stop();
    tgBot?.stop();
  };
  let activate = release.activate;
  const startBackground = () => {
    activate?.();
    activate = undefined;
    recoverQueuedRuns();
    reloadTelegramBot();
    watchdog.start();
    alwaysOnRuntime.start();
    scheduler.start();
    deskWatcher.start();
  };
  const { server } = createApiServer({
    config, tx, projects, tasks, memories, memoryService, ops, settings, briefing, searchAndUsage,
    executors, runManager, sse, onTelegramConfigChanged: reloadTelegramBot, alwaysOn, profiles, mcpHub,
    deskRepo, deskWatcher, deskRunner, watchdog, feedbackRepo, ...release,
    onDrainChange: (draining) => draining ? stopBackground() : startBackground(),
    activeBackgroundWork: () => Number(alwaysOnRuntime.isBusy) + deskWatcher.activeScans + Number(tgBot?.isProcessingUpdates ?? false),
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (!release.staged) startBackground();
  console.log(`[pegas-v2] listening on http://${config.host}:${config.port} (executors: ${executors.listIds().join(', ')})`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopBackground();
    sse.closeAll();
    server.close();
    await runManager.cancelAllActive(3000);
    tx.close();
    await bridge.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[pegas-v2] fatal startup error:', err);
  process.exit(1);
});
