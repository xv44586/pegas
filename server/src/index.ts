import { readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.js';
import { createApiServer } from './api/server.js';
import { SseHub } from './api/sse-hub.js';
import { LocalBridgeServer } from './bridge/local-bridge.js';
import { TelegramBotChannel, telegramLegacyAccountKey } from './channels/telegram/bot.js';
import { routeTelegramUpdate, scopedTelegramMessage } from './channels/telegram/routing.js';
import { isTelegramReviewApproval, TelegramApprovalButtons } from './channels/telegram/approval-buttons.js';
import { canNotifyTelegramTask, telegramAccount } from './channels/telegram/account.js';
import { prepareTelegramWorkerNotice } from './channels/telegram/worker-clarification-notice.js';
import { recoverUnverifiedApprovals } from './domain/approval-lock.js';
import { dispatchQueuedResume } from './scheduler/approval-resume.js';
import { AlwaysOnRuntime } from './domain/always-on-runtime.js';
import { OutboxDeliveryError } from './domain/errors.js';
import { createDefaultAutoGuardClassifier } from './domain/auto-guard.js';
import { BriefingService } from './domain/briefing-service.js';
import { ContextAssembler } from './domain/context-assembler.js';
import { MemoryService } from './domain/memory-service.js';
import { PrivacyMasker } from './domain/privacy-masker.js';
import { RoleProfileLoader } from './domain/profile-loader.js';
import { SearchAndUsageService } from './domain/search-and-usage.js';
import { SettingsService } from './domain/settings-service.js';
import { TaskWatchdog } from './domain/task-watchdog.js';
import { observeSteering } from './domain/steering-evidence.js';
import { BuiltinAgentAdapter } from './executor/adapters/builtin-agent-adapter.js';
import { createClaudeCodeAdapter } from './executor/adapters/claude-code-adapter.js';
import { createCodexAdapter } from './executor/adapters/codex-adapter.js';
import { createDshAdapter } from './executor/adapters/dsh-adapter.js';
import { MockExecutorAdapter } from './executor/adapters/mock-adapter.js';
import { createPiAdapter } from './executor/adapters/pi-adapter.js';
import { createPiRpcAdapter } from './executor/adapters/pi-rpc-adapter.js';
import { SleepGuard } from './executor/caffeinate.js';
import { recoverWorkspaceEditRuns } from './executor/workspace-approval.js';
import { PortAllocator } from './executor/port-allocator.js';
import { projectCheckRecovery, recoverInterruptedProjectChecks } from './executor/project-checks.js';
import { ExecutorRegistry } from './executor/registry.js';
import { RunManager } from './executor/run-manager.js';
import { resolveExecutorLlmBinding } from './executor/run-manager-helpers.js';
import { WorktreeManager } from './executor/worktree-manager.js';
import { loadExternalMcpRegistry } from './mcp/external-mcp-registry.js';
import { ExternalMcpManager } from './mcp/external-mcp-manager.js';
import { PlaywrightRuntime } from './mcp/playwright-runtime.js';
import { BrowserProfileBusy, PlaywrightProfile } from './mcp/playwright-profile.js';
import { CuaService } from './mcp/cua-service.js';
import { cuaNeedsReview, cuaReviewMessage } from './mcp/cua-receipt.js';
import { HttpError } from './domain/errors.js';
import { LocalMcpHub } from './mcp/mcp-hub.js';
import { SingleProcessScheduler } from './scheduler/scheduler.js';
import { InboxMessageRuns, isQueuedInboxMessageRun } from './scheduler/inbox-message-runs.js';
import { queuedStartKey, recoverQueuedStart } from './scheduler/queued-start.js';
import { isQueuedRoutedRun, recoverCompletedFollowUps, recoverRoutedRun, recoverRoutedSteers } from './scheduler/routed-message-runs.js';
import { isQueuedScheduledRun, ScheduledRunDispatcher } from './scheduler/scheduled-runs.js';
import { TransactionManager } from './storage/db.js';
import { DeskRunner } from './domain/desk-runner.js';
import { DeskWatcher } from './domain/desk-watcher.js';
import { EmergencyStop, restoreEmergencyStop } from './domain/emergency-stop.js';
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
    const release = {
      releaseId, staged: true,
      activate: () => {
        const claim = JSON.parse(readFileSync(stage, 'utf-8')) as { id?: string; pid?: number };
        if (claim.id !== releaseId || claim.pid !== process.pid) throw new Error('Stage no longer belongs to this instance.');
        unlinkSync(stage);
        release.staged = false;
      },
    };
    return release;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { releaseId, staged: false };
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const browserSetupKey = process.env.PEGAS_DESKTOP_BROWSER_SETUP;
  delete process.env.PEGAS_DESKTOP_BROWSER_SETUP;
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir);
  await bridge.start();
  let db: TransactionManager | undefined;
  try {
    const release = getReleaseState(config.homeDir);
    db = new TransactionManager(config.dbPath);
    await startService(config, db, bridge, release, browserSetupKey);
  } catch (err) {
    await bridge.close();
    db?.close();
    throw err;
  }
}

async function startService(
  config: ReturnType<typeof loadConfig>, tx: TransactionManager, bridge: LocalBridgeServer,
  release: ReturnType<typeof getReleaseState>, browserSetupKey?: string,
): Promise<void> {
  const masker = new PrivacyMasker();
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, masker);
  const memories = new MemoryRepository(tx);
  const ops = new OpsRepository(tx);
  const cua = config.piRpcBinary ? new CuaService(ops) : undefined;
  const savedEmergency = cua ? restoreEmergencyStop(ops, tasks, cua.processGroups()) : null;
  const alwaysOn = new AlwaysOnRepository(tx);
  const feedbackRepo = new FeedbackRepository(tx);
  const profiles = new RoleProfileLoader(config.homeDir);
  const memoryService = new MemoryService(memories, masker, config.memoryDir, config.projectsDir);
  const startupSweep = memoryService.sweepExpiredAndRefresh();
  if (startupSweep.archivedCount > 0) {
    console.log(`[pegas-v2] archived ${startupSweep.archivedCount} expired memories on startup.`);
  }
  const contextAssembler = new ContextAssembler(config.memoryDir, config.projectsDir, config.artifactsDir, masker);
  const settings = new SettingsService(ops, process.env, config.piRpcBinary ? 'pi' : undefined);
  const briefing = new BriefingService(projects, tasks, memories, ops, feedbackRepo);
  const searchAndUsage = new SearchAndUsageService(tx);
  const sse = new SseHub();
  const mcpHub = new LocalMcpHub(config.homeDir, memories, tasks, searchAndUsage);
  mcpHub.buildCapabilityInstructions();

  bridge.setRepositories(memories, tasks);
  if (config.piRpcBinary) {
    const registry = loadExternalMcpRegistry(config.homeDir);
    const runtime = new PlaywrightRuntime(config.homeDir);
    const profile = new PlaywrightProfile(config.homeDir, runtime, ops);
    bridge.setExternalMcp(new ExternalMcpManager(runtime, profile, cua), registry, () => loadExternalMcpRegistry(config.homeDir));
    if (browserSetupKey && profile.supported) {
      let opening: AbortController | undefined;
      bridge.setBrowserSetup(browserSetupKey, async action => {
        if (release.staged) throw new HttpError(409, 'staged_browser_setup', '启用候选版本后再打开登录窗口。');
        if (action === 'open' && opening?.signal.aborted) {
          throw new HttpError(409, 'browser_install_stopping', '浏览器安装正在停止，请稍后再打开登录窗口。');
        }
        try {
          if (action === 'finish') {
            opening?.abort();
            await profile.finishDesktop();
          } else if (!opening) {
            const operation = new AbortController();
            opening = operation;
            try {
              await runtime.install(operation.signal);
              if (!operation.signal.aborted && !bridge.toolsPaused) await profile.openDesktop();
            } catch (error) {
              if (!operation.signal.aborted) throw error;
            } finally {
              if (opening === operation) opening = undefined;
            }
          }
        } catch (error) {
          if (error instanceof BrowserProfileBusy) {
            const message = profile.status() === 'recovery_required' ? '尚未确认上一个 Pegas 浏览器已退出。请退出该浏览器后重试。'
              : '登录资料正在被其他事项使用。请等待该事项结束后重试。';
            throw new HttpError(409, 'browser_profile_busy', message);
          }
          throw new HttpError(503, 'browser_setup_unavailable', '暂时无法打开或关闭 Pegas 浏览器。请检查网络或重启应用后重试。');
        }
      });
    }
  }
  bridge.setHandlers({ onSteeringEvidence: (body, scope) => observeSteering({ tasks, ops, sse }, scope, body) });
  if (savedEmergency) bridge.pauseForEmergencyStop();
  if (config.piRpcBinary) recoverRoutedSteers(tx, tasks);
  await recoverInterruptedProjectChecks(config, ops);
  const checkRecovery = projectCheckRecovery(config, ops);

  if (config.piRpcBinary) recoverWorkspaceEditRuns(tx, ops, tasks, new Set(savedEmergency?.affected.map(({ runId }) => runId)));
  const outstandingRuns = tasks.listZombieRuns();
  const queuedResumedRuns = outstandingRuns.filter((z) => z.status === 'queued' && z.triggerKind === 'resume_child');
  for (const zombie of outstandingRuns) {
    if (isQueuedScheduledRun(zombie) || isQueuedInboxMessageRun(zombie) || isQueuedRoutedRun(zombie)) continue;
    if (zombie.status === 'queued' && zombie.triggerKind === 'resume_child') continue;
    if (config.piRpcBinary && zombie.status === 'queued' && ops.getKv(queuedStartKey(zombie.id))) continue;
    if (savedEmergency && (zombie.status === 'queued' || (savedEmergency.phase !== 'stopped' && savedEmergency.affected.some(({ runId }) => runId === zombie.id)))) continue;
    if (!config.piRpcBinary && zombie.pgid && zombie.pgid !== process.pid) {
      try {
        process.kill(-zombie.pgid, 'SIGTERM');
      } catch {
        // Already exited
      }
    }
    const reason = savedEmergency ? '急停中断。请先核对外部动作，再确认是否重试。' : 'Interrupted by server restart or sleep; ready to retry.';
    const needsReview = zombie.taskId && cuaNeedsReview(ops, zombie.taskId, zombie.id);
    tasks.markRunFailed(zombie.id, needsReview ? cuaReviewMessage : reason);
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
  if (config.piRpcBinary) {
    executors.register(createPiRpcAdapter(config.piRpcBinary, config.piRpcEntry));
  } else {
    executors.register(
      new BuiltinAgentAdapter(settings, memories, tx, memoryService, alwaysOn, createDefaultAutoGuardClassifier(settings)),
    );
    executors.register(new MockExecutorAdapter());
    executors.register(createDshAdapter());
    executors.register(createPiAdapter());
    executors.register(createClaudeCodeAdapter());
    executors.register(createCodexAdapter());
  }

  const telegramIngressToken = randomUUID();
  let tgBot: TelegramBotChannel | null = null;
  let tgApprovalButtons: TelegramApprovalButtons | undefined;
  let telegramHandoff = Promise.resolve();
  let telegramHandoffsPending = 0;
  let telegramGeneration = 0;
  const reloadTelegramBot = (bindExistingAccount = false) => {
    const generation = ++telegramGeneration;
    const previousBot = tgBot;
    const previousButtons = tgApprovalButtons;
    previousBot?.stop();
    previousButtons?.stop();
    tgBot = null;
    tgApprovalButtons = undefined;
    const stopped = Promise.allSettled([telegramHandoff, previousBot?.whenStopped(), previousButtons?.whenStopped()]);
    telegramHandoffsPending += 1;
    const tgCfg = settings.getTelegramStored();
    const chatId = Number(tgCfg.allowedUserId || '0');
    if (!tgCfg.enabled || !tgCfg.botToken || !Number.isSafeInteger(chatId) || chatId <= 0) {
      if (bindExistingAccount && config.piRpcBinary) ops.insertKvIfAbsent(telegramLegacyAccountKey, null);
      telegramHandoff = stopped.then(() => { telegramHandoffsPending -= 1; });
      return;
    }
    const channel = new TelegramBotChannel(tgCfg.botToken, chatId, ops, config.inboxFilesDir, { startHour: 23, endHour: 8 },
      { proxyUrl: tgCfg.proxyUrl, apiBaseUrl: tgCfg.apiBaseUrl, approvalCallbacks: Boolean(config.piRpcBinary) });
    if (bindExistingAccount && config.piRpcBinary) ops.insertKvIfAbsent(telegramLegacyAccountKey, channel.account);
    telegramHandoff = stopped.then(() => {
      if (generation !== telegramGeneration || isDraining()) return;
      const buttons = config.piRpcBinary ? new TelegramApprovalButtons({
        config, tasks, ops, emergencyStop, ingressToken: telegramIngressToken,
        isAuthorized: () => {
          const current = settings.getTelegramStored();
          return current.enabled && current.notifyApproval
            && channel.account === telegramAccount(current.botToken, Number(current.allowedUserId));
        },
      }, channel, chatId) : undefined;
      tgBot = channel;
      tgApprovalButtons = buttons;
      buttons?.start();
      channel.startPolling((update) => routeTelegramUpdate({ config, tasks, alwaysOn, ops, sse, ingressToken: telegramIngressToken,
        emergencyStop, telegramOwnerId: chatId, approvalButtons: buttons, isCurrentTelegram: () => generation === telegramGeneration && !isDraining(),
        canReadImages: () => resolveExecutorLlmBinding(settings)?.visionEnabled === true }, channel, update));
      console.log('[pegas-v2] Telegram channel active (long-polling started).');
    }).finally(() => { telegramHandoffsPending -= 1; });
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
  const queuedWorkspacePolicy = config.piRpcBinary ? () => settings.getStored().approvalPolicy ?? 'ask' as const : undefined;
  const scheduledRuns = new ScheduledRunDispatcher(ops, tasks, projects, runManager, sse, () => settings.getStored().defaultExecutor || 'builtin', queuedWorkspacePolicy);
  const inboxMessageRuns = new InboxMessageRuns(ops, tasks, runManager, sse, () => settings.getStored().defaultExecutor || 'builtin', queuedWorkspacePolicy);
  let recoveredQueuedRuns = false;
  const recoverQueuedRuns = () => {
    if (emergencyStop?.paused || (recoveredQueuedRuns && !config.piRpcBinary)) return;
    recoveredQueuedRuns = true;
    const recoverable = config.piRpcBinary ? tasks.listZombieRuns() : outstandingRuns;
    for (const run of recoverable.filter(isQueuedScheduledRun)) {
      void scheduledRuns.recover(run).catch((err: unknown) => console.error(`[pegas-scheduler] recovery failed for ${run.id}:`, err));
    }
    for (const run of recoverable.filter(isQueuedInboxMessageRun)) {
      void inboxMessageRuns.recover(run).catch((err: unknown) => console.error(`[pegas-inbox] recovery failed for ${run.id}:`, err));
    }
    for (const run of recoverable.filter(isQueuedRoutedRun)) {
      void recoverRoutedRun(config, tasks, runManager, run, ops).catch((err: unknown) => console.error(`[pegas-router] recovery failed for ${run.id}:`, err));
    }
    if (config.piRpcBinary) {
      for (const run of recoverable.filter(run => run.status === 'queued' && ops.getKv(queuedStartKey(run.id)))) {
        void recoverQueuedStart(config, ops, tasks, runManager, run).catch(() => {
          if (tasks.markRunFailed(run.id, '无法恢复待运行轮次的附件或上下文，请在事项中检查。')) {
            if (run.taskId) sse.broadcast({ type: 'task_updated', taskId: run.taskId, status: 'failed' });
          }
        });
      }
    }
    if (config.piRpcBinary) recoverCompletedFollowUps(tx, runManager);
    for (const run of config.piRpcBinary ? recoverable.filter(run => run.status === 'queued' && run.triggerKind === 'resume_child') : queuedResumedRuns) {
      void dispatchQueuedResume({ config, tasks, ops, runManager, sse }, run)
        .catch((err: unknown) => console.error(`[pegas-resume] recovery failed for ${run.id}:`, err));
    }
  };
  const emergencyStop = config.piRpcBinary ? new EmergencyStop({ ops, tasks, sse, config, runs: runManager, bridge,
    restoreQueue: () => { recoverQueuedRuns(); alwaysOnRuntime.wake(); } }) : undefined;
  if (emergencyStop && browserSetupKey) {
    bridge.setEmergencyControl(browserSetupKey, (action, signal) => {
      if (action === 'status') return emergencyStop.status();
      if (release.staged) throw new HttpError(503, 'release_staged', '候选尚未接管，暂不能修改全局急停状态。');
      if (action === 'stop') return emergencyStop.stop();
      return emergencyStop.resumeWhenVerifiedFromDesktop(signal, () => {
        if (isDraining()) throw new HttpError(409, 'server_draining', '维护期间无法恢复队列。');
      });
    });
  }

  const alwaysOnRuntime = new AlwaysOnRuntime(alwaysOn, {
    onInboxBatch: async (batch) => {
      for (const ev of batch) {
        if (ev.payload.kind === 'timer_fired') await scheduledRuns.dispatch(ev);
        else await inboxMessageRuns.dispatch(ev);
      }
    },
    onOutboxDeliver: async (msg) => {
      const tgCfg = settings.getTelegramStored();
      const channel = tgBot;
      if ((msg.targetChannel === 'telegram' || msg.targetChannel === 'all') && tgCfg.enabled) {
        const clarification = config.piRpcBinary && msg.kind === 'clarification_question';
        const allowClarification = clarification && tgCfg.notifyApproval;
        const allowApproval = msg.kind === 'approval_request' && tgCfg.notifyApproval;
        const allowDelivery = msg.kind === 'delivery_card' && tgCfg.notifyDelivery;
        const allowOther = msg.kind === 'briefing_digest' ? tgCfg.notifyBriefing : msg.kind !== 'approval_request' && msg.kind !== 'delivery_card' && !clarification;
        if (!channel && telegramHandoffsPending && (allowApproval || allowDelivery || allowOther || allowClarification)) {
          throw new OutboxDeliveryError('Telegram 配置切换中。');
        }
        if (channel && (!msg.payload.reminderTelegramAccount || msg.payload.reminderTelegramAccount === channel.account) &&
            canNotifyTelegramTask(ops, msg.taskId, channel.account) && (allowApproval || allowDelivery || allowOther || allowClarification)) {
          const dedupeKey = msg.dedupeKey;
          const approvalId = allowApproval && dedupeKey?.startsWith('apr:') ? dedupeKey.slice(4) : undefined;
          const urgent = msg.priority === 'urgent';
          const text = allowClarification ? prepareTelegramWorkerNotice(ops, tasks, msg, channel.account, String(Number(tgCfg.allowedUserId))) : msg.summaryText;
          const messageId = text === undefined ? undefined : tgApprovalButtons && approvalId && isTelegramReviewApproval(approvalId)
            ? await tgApprovalButtons.sendNotice(msg.summaryText, approvalId, urgent)
            : await channel.sendText(text, { urgent });
          if (messageId !== undefined) {
            const externalId = config.piRpcBinary ? scopedTelegramMessage(Number(tgCfg.allowedUserId), messageId, channel.account) : String(messageId);
            if (allowClarification) alwaysOn.linkWorkerClarificationNotice(msg.id, externalId);
            return { externalId };
          }
        }
      }
      return { externalId: `web-${Date.now()}` };
    },
  });

  const scheduler = new SingleProcessScheduler(ops, briefing, (report, occurrenceId) => {
    const tgCfg = settings.getTelegramStored();
    if (tgCfg.enabled && tgCfg.notifyBriefing && tgCfg.botToken && Number.isSafeInteger(Number(tgCfg.allowedUserId)) && Number(tgCfg.allowedUserId) > 0) {
      const text = `Pegas 每日简报 (${report.generatedAt.slice(0, 10)})：进行中 ${report.runningCount} · 等待我 ${report.waitingCount} · 昨日费用 $${report.yesterdaySpendUsd.toFixed(4)}`;
      alwaysOn.enqueueOutbox({
        kind: 'briefing_digest', targetChannel: 'telegram', priority: 'normal',
        taskId: null, runId: null, timelineEventId: null, dedupeKey: occurrenceId,
        summaryText: text, payload: { markdown: text, actions: [] },
      });
    }
  }, alwaysOn, memoryService, undefined, () => { alwaysOnRuntime.wake(); sse.broadcast({ type: 'inbox_updated' }); });
  const deskRepo = new DeskRepository(tx);
  recoverUnverifiedApprovals(tasks, ops, deskRepo, alwaysOn);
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

  let backgroundEpoch = 0;
  const stopBackground = () => {
    backgroundEpoch += 1;
    telegramGeneration += 1;
    checkRecovery.stop();
    watchdog.stop();
    deskWatcher.stop();
    alwaysOnRuntime.stop();
    scheduler.stop();
    tgApprovalButtons?.stop();
    tgBot?.stop();
  };
  const startBackground = async () => {
    const epoch = backgroundEpoch;
    recoverQueuedRuns();
    reloadTelegramBot(true);
    for (let pendingTelegram: Promise<void> | undefined; pendingTelegram !== telegramHandoff;) {
      pendingTelegram = telegramHandoff;
      await pendingTelegram;
      if (epoch !== backgroundEpoch || isDraining()) return;
    }
    watchdog.start();
    checkRecovery.start();
    alwaysOnRuntime.start();
    scheduler.start();
    if (!config.piRpcBinary) deskWatcher.start();
  };
  const { server, isDraining } = createApiServer({
    config, tx, projects, tasks, memories, telegramIngressToken, memoryService, ops, settings, briefing, searchAndUsage,
    executors, runManager, sse, onTelegramConfigChanged: reloadTelegramBot, alwaysOn, profiles, mcpHub,
    deskRepo, deskWatcher, deskRunner: config.piRpcBinary ? undefined : deskRunner, watchdog, feedbackRepo, emergencyStop, ...release,
    onDrainChange: (draining) => draining ? stopBackground()
      : void startBackground().catch(() => console.error('[pegas] Could not restart background services.')),
    activeBackgroundWork: () => Number(alwaysOnRuntime.isBusy) + deskWatcher.activeScans
      + Number(tgBot?.isProcessingUpdates ?? false) + Number(tgApprovalButtons?.busy ?? false) + telegramHandoffsPending + Number(checkRecovery.isBusy),
  });
  server.listen(config.port, config.host);
  await once(server, 'listening');
  if (!release.staged) await startBackground();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopBackground();
    sse.closeAll();
    server.close();
    await runManager.cancelAllActive(3000);
    const stopping = emergencyStop?.whenIdle();
    if (stopping) await Promise.race([stopping, delay(2_000, undefined, { ref: false })]);
    await checkRecovery.waitForIdle()?.catch(() => undefined);
    await bridge.close();
    const telegramStopped = Promise.allSettled([telegramHandoff, tgBot?.whenStopped(), tgApprovalButtons?.whenStopped()]);
    await Promise.race([telegramStopped, delay(2_500, undefined, { ref: false })]);
    tx.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  if (process.connected) process.send?.({ type: 'pegas:server-listening', bridgeAddress: config.bridgeSocketPath }, (error) => {
    if (error) console.warn('[pegas-v2] Could not announce desktop startup:', error.message);
  });
  console.log(`[pegas-v2] listening on http://${config.host}:${config.port} (executors: ${executors.listIds().join(', ')})`);
}

main().catch((err) => {
  console.error('[pegas-v2] fatal startup error:', err);
  process.exit(1);
});
