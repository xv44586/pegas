import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RunPriority, Task, WorkerSlotStatus } from '@pegas/contracts';
import type { UploadedAttachment } from '../api/upload-and-telegram.js';
import { checkBudget } from '../domain/budget-guard.js';
import { publishWorkerDelivery } from '../domain/conversation-delivery.js';
import { finishSteering } from '../domain/steering-evidence.js';
import { parseProjectDelivery, projectArtifactRoots } from '../domain/project-artifacts.js';
import { writeProgressCheckpoint } from '../domain/progress-checkpoint.js';
import { RunTelemetryTracker } from '../domain/turn-checks.js';
import type { ExecutorHandle } from './adapter.js';
import { cancelWorkersForShutdown, cancelWorkerRun, type RunCancelOptions } from './run-cancellation.js';
import { WorkerStopUnconfirmedError } from '../domain/errors.js';
import { recordRunArtifact, prepareRunProjects } from './run-artifacts.js';
import { recordWorkerApproval } from './run-approval.js';
import { projectCommandWorker } from './project-command-approval.js';
import { drainQueuedFollowUps, forwardLiveApproval, forwardLiveInstruction, supersedeAndRerunTask } from './run-followups.js';
import { assembleRunContext, imageBindingCurrent, maybeConvertBlockedToIntervention, recordRunFailure, recordRunProgressNote, resolveExecutorLlmBinding, resolveExecutorStateDir, selectRunExecutor, type RunOptions } from './run-manager-helpers.js';
import { WorkerSlotScheduler } from './slot-scheduler.js';
import { flushAbortedToolCalls, toRunToolSseMessage } from './tool-result-parser.js';
import { captureGitBaseline, persistRunGitDiffArtifacts, type GitRunBaseline } from './git-diff-collector.js';
import { parkWorkerAtToolBudget, publishBudgetProgress } from './worker-budget-continuation.js';
import { parseWorkerBudgetProgress, WorkerStepBudget } from './worker-step-budget.js';
import { noteWorkspaceStopped, prepareRunWorkspace, prepareWorkspaceControls, waitForParkedWorker } from './run-workspace.js';
import { claimDurableRun } from '../scheduler/approval-resume.js';
import { queuedStartKey, rememberQueuedStart } from '../scheduler/queued-start.js';
import { RunFlights, type RunFlight } from './run-flights.js';
import type { RunManagerDependencies } from './run-manager-dependencies.js';
import { cuaNeedsReview, cuaReviewMessage } from '../mcp/cua-receipt.js';

export class RunManager {
  readonly #activeHandles = new Map<string, ExecutorHandle>();
  readonly #activeRunIds = new Map<string, string>();
  readonly #cancelledRuns = new Set<string>();
  readonly #slots: WorkerSlotScheduler;
  readonly #flights = new RunFlights();

  private readonly stores: RunManagerDependencies['stores'];
  private readonly runtime: RunManagerDependencies['runtime'];
  private readonly workspace: NonNullable<RunManagerDependencies['workspace']>;
  private readonly control: RunManagerDependencies['control'];

  constructor({ stores, runtime, workspace = {}, control }: RunManagerDependencies) {
    this.stores = stores;
    this.runtime = runtime;
    this.workspace = workspace;
    this.control = control;
    this.#slots = new WorkerSlotScheduler(runtime.config.maxConcurrentWorkers, 1);
  }

  activeCount(): number { return this.#activeHandles.size; }
  getSlotStatus(): WorkerSlotStatus { return this.#slots.status(); }
  hasActiveHandle(taskId: string): boolean { return this.#activeHandles.has(taskId); }
  pauseForEmergencyStop() {
    this.#slots.pause();
    return this.#flights.freeze(this.#cancelledRuns);
  }
  stopEmergencyRuns() { return this.#flights.settle((handle, runId) => this.#stopWorkspaceWorker(handle, runId, true)); }
  releaseEmergencyRuns() { this.#flights.release((taskId, runId) => this.#cleanupRunState(taskId, runId, true, true)); }
  resumeAfterEmergencyStop() { this.#slots.resume(); }
  #cleanupRunState(taskId: string, runId: string, releaseSlot = true, confirmed = false): void {
    if (this.#activeRunIds.get(taskId) === runId) this.#activeRunIds.delete(taskId);
    if (!confirmed && this.#flights.holds(runId)) return;
    this.#cancelledRuns.delete(runId);
    if (releaseSlot) this.#slots.release(taskId, runId);
  }
  async startRun(task: Task, runId: string, instruction?: string, attachments?: UploadedAttachment[], priority: RunPriority = 'human', runOpts?: RunOptions): Promise<void> {
    const policy = this.stores.settings?.getStored().approvalPolicy ?? 'ask';
    if (this.runtime.config.piRpcBinary && runOpts?.resumeFromRunId && !await waitForParkedWorker(this.#approvalDeps(), task.id, runId, runOpts.resumeFromRunId,
      () => this.#slots.stopped)) return;
    const acquired = await this.#flights.withTaskGate(task.id, async () => {
      const queuedOptions = { ...runOpts, durableQueue: true };
      const remember = () => rememberQueuedStart(this.stores.ops, this.stores.tasks, task, runId, { instruction, attachments, priority, options: queuedOptions }, policy);
      if (this.#slots.stopped) {
        if (this.runtime.config.piRpcBinary && !runOpts?.durableQueue && this.stores.tasks.getTask(task.id)?.activeRunId === runId) remember();
        return false;
      }
      if (runOpts?.durableQueue) {
        const current = this.stores.tasks.getTask(task.id);
        if (current?.status !== 'queued' || current.activeRunId !== runId || this.#slots.getActiveRunId(task.id) === runId) return false;
      }
      if (this.#activeHandles.has(task.id) || this.#slots.isActive(task.id)) {
        const prevRunId = this.#activeRunIds.get(task.id) ?? this.#slots.getActiveRunId(task.id) ?? undefined;
        if (prevRunId) this.#cancelledRuns.add(prevRunId);
        if (this.runtime.config.piRpcBinary && prevRunId && !this.#activeHandles.has(task.id)) await this.#flights.waitForLaunch(prevRunId);
        const prevHandle = this.#activeHandles.get(task.id);
        if (prevHandle) {
          const stop = this.#stopWorkspaceWorker(prevHandle, prevRunId);
          if (prevHandle.requiresStopConfirmation) await stop;
          else await stop.catch(() => undefined);
          this.#activeHandles.delete(task.id);
        }
        if (prevRunId && !this.#flights.holds(prevRunId)) this.#slots.release(task.id, prevRunId);
      }
      if (this.runtime.config.piRpcBinary && !runOpts?.durableQueue) {
        if (this.#slots.stopped && this.stores.tasks.getTask(task.id)?.activeRunId !== runId) return false;
        remember();
        runOpts = queuedOptions;
      }
      if (this.#slots.stopped) return false;
      if (!runOpts?.durableQueue) {
        this.stores.tasks.writeAheadQueuedRun(task, runId, { parentRunId: runOpts?.parentRunId, triggerKind: runOpts?.triggerKind, triggerInstruction: runOpts?.triggerInstruction ?? instruction ?? null });
      }
      const slot = this.#slots.tryAcquire(task.id, runId, priority);
      if (!slot) {
        if (!runOpts?.durableQueue) this.control.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'queued' });
        this.#slots.enqueue(task.id, runId, priority, () => {
          if (this.#cancelledRuns.has(runId)) {
            this.#cleanupRunState(task.id, runId);
            return;
          }
          if (!runOpts?.durableQueue) {
            this.stores.tasks.updateTaskStatus(task.id, 'running');
            this.control.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'running' });
          }
          void this.#flights.start(task.id, runId, flight => this.#executeRun(task, flight, instruction, attachments, runOpts));
        });
        return false;
      }
      if (!runOpts?.durableQueue) { this.#activeRunIds.set(task.id, runId); this.stores.tasks.updateTaskStatus(task.id, 'running', runId); }
      return true;
    });
    if (!acquired) return;
    if (this.#slots.stopped) this.#cleanupRunState(task.id, runId);
    else await this.#flights.start(task.id, runId, flight => this.#executeRun(task, flight, instruction, attachments, runOpts));
  }

  async #executeRun(task: Task, flight: RunFlight, instruction?: string, attachments?: UploadedAttachment[], runOpts?: RunOptions): Promise<void> {
    const { runId } = flight;
    let allocated: { api: number; web: number; release: () => void } | null = null;
    let sleepAcquired = false;
    const execId = task.executorId;
    try {
      if (runOpts?.durableQueue) {
        const claimed = claimDurableRun(this.stores.ops, this.stores.tasks, task.id, runId, runOpts.triggerKind);
        if (!claimed) {
          this.#cleanupRunState(task.id, runId);
          return;
        }
        this.stores.ops.deleteKv(queuedStartKey(runId));
        this.control.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'running' });
      }
      this.#activeRunIds.set(task.id, runId);
      const commandWorker = projectCommandWorker(this.stores.ops, runId);
      const adapter = commandWorker ? undefined : await selectRunExecutor(this.runtime.executors, execId, Boolean(this.runtime.config.piRpcBinary));
      if (this.#cancelledRuns.has(runId)) {
        this.#cleanupRunState(task.id, runId);
        return;
      }
      const workspace = await prepareRunWorkspace({
        task, runId, runOpts, tasks: this.stores.tasks, projects: this.stores.projects, ops: this.stores.ops, worktrees: this.workspace.worktrees,
        homeDir: this.runtime.config.homeDir, candidateRoot: this.runtime.config.piRpcBinary ? this.runtime.config.worktreesDir : undefined,
      });
      if (!workspace || this.#cancelledRuns.has(runId) || this.stores.tasks.getTask(task.id)?.activeRunId !== runId) {
        this.#cleanupRunState(task.id, runId);
        return;
      }
      const { workDir, branchName, project } = workspace;
      const gitBaseline = captureGitBaseline(workDir, Boolean(this.runtime.config.piRpcBinary), workspace.baseHead);
      const projectRoots = projectArtifactRoots(workDir, runOpts?.grantedDirs);
      allocated = this.workspace.ports ? this.workspace.ports.allocatePair() : { api: 4320, web: 4321, release: () => undefined };
      const budget = new WorkerStepBudget(runOpts?.maxToolSteps ?? this.runtime.config.maxRunToolSteps);
      const stopParkedRun = (failure?: string) => {
        if (failure && this.runtime.config.piRpcBinary) this.runtime.bridge?.revokeCapability(runId);
        const handle = flight.handle;
        if (handle) void this.#flights.withTaskGate(task.id, async () => {
          await this.#stopWorkspaceWorker(handle, runId);
          if (failure) this.#recordFailure(task, runId, execId, failure);
        }).catch((error) => console.warn(`Could not complete parked Run cleanup ${runId}.`, error));
      };
      const llmBinding = resolveExecutorLlmBinding(this.stores.settings);
      const { approvalPolicy, workspaceTools, skillRuntime, attachmentTools, externalMcp, askClarification, decorate, editOutcome } = await prepareWorkspaceControls({
        memoryService: this.stores.memoryService, projects: this.stores.projects, config: this.runtime.config, ops: this.stores.ops, bridge: this.runtime.bridge, workspace, task, runId, budget, attachments,
        canReadImages: () => imageBindingCurrent(this.stores.settings, llmBinding), readTelegram: () => this.stores.settings?.getTelegramStored(),
        readPolicy: () => this.stores.settings?.getStored().approvalPolicy ?? 'ask',
        checkRunning: () => !this.#slots.stopped && !this.#cancelledRuns.has(runId),
        publishProgress: (text) => recordRunProgressNote(this.stores.ops, this.control.sse, task.id, runId, text),
        approvals: { ledger: this.#approvalDeps(), stop: stopParkedRun },
      });
      if (this.#cancelledRuns.has(runId)) {
        allocated.release();
        this.#cleanupRunState(task.id, runId);
        return;
      }
      const workspaceReceipt = (callId: string) => this.runtime.bridge?.getWorkspaceToolReceipt(runId, callId);
      const toolScope = {
        approvalPolicy, skills: skillRuntime, canAskClarification: Boolean(askClarification),
        workspaceToolReceipt: workspace.authorizeToolWorkspace ? workspaceReceipt : undefined,
        memoryTools: workspaceTools?.memory && { canPropose: workspaceTools.memory.canPropose(), hasProject: task.projectId !== null, receipt: workspaceReceipt },
        externalMcpReceipt: externalMcp ? (callId: string) => this.runtime.bridge?.getExternalMcpReceipt(runId, callId) : undefined,
        attachmentToolReceipt: attachmentTools ? (callId: string) => this.runtime.bridge?.getAttachmentToolReceipt(runId, callId) : undefined,
      };
      const assembled = commandWorker ? undefined : assembleRunContext({ config: this.runtime.config, ops: this.stores.ops, tasks: this.stores.tasks, alwaysOn: this.stores.alwaysOn,
        contextAssembler: this.runtime.contextAssembler, profiles: this.stores.profiles, task, runId, project, attachments,
        instruction: editOutcome ? [instruction, editOutcome].filter(Boolean).join('\n\n') : instruction,
        resumeFromRunId: runOpts?.resumeFromRunId, budgetInstruction: budget.instruction,
        attachmentCatalog: attachmentTools?.catalog, piToolScope: adapter?.id === 'pi' ? toolScope : undefined });
      const executorStateDir = resolveExecutorStateDir(this.runtime.config.executorsDir ?? join(this.runtime.config.homeDir, 'executors'), execId, task.projectId);
      if (!commandWorker) mkdirSync(executorStateDir, { recursive: true, mode: 0o700 });
      const capabilityFilePath = (!commandWorker && this.runtime.bridge?.issueCapability(runId, task.projectId, task.id,
        { requireLiveRun: Boolean(this.runtime.config.piRpcBinary), workspaceTools, attachmentTools, externalMcp, askClarification })) || this.runtime.config.tmpDir;
      const now = new Date().toISOString();
      const worker = commandWorker ?? await adapter!.startRun({
        runId, taskId: task.id, workerProfile: task.workerProfile,
        workingDirectory: workDir, executorStateDir, llmBinding, ...toolScope,
        steeringEvidence: Boolean(this.runtime.config.piRpcBinary && this.runtime.bridge), resumeExternalWrite: externalMcp?.resumeWrite,
        workspaceAliases: workspaceTools ? workspace.externalAliases : undefined,
        grantedDirs: runOpts?.grantedDirs,
        allocatedPorts: { api: allocated.api, web: allocated.web },
        capabilityFilePath, context: assembled!.context,
        resumeSessionRef: runOpts?.resumeSessionRef ?? null,
        allowedConnectionIds: project?.allowedConnectionIds ?? [],
        managedToolsPath: this.runtime.config.toolsDir,
        budgetLimits: { maxUsd: this.runtime.config.maxRunUsd, maxToolSteps: budget.limit },
      });
      flight.handle = worker;
      const handle = flight.handle = decorate?.(worker) ?? worker;
      this.#activeHandles.set(task.id, handle);
      this.stores.tasks.insertRun({
        id: runId, taskId: task.id, executorId: execId, executionMode: 'standard', status: 'running',
        parentRunId: runOpts?.parentRunId ?? null, triggerKind: runOpts?.triggerKind ?? 'initial', triggerInstruction: runOpts?.triggerInstruction ?? instruction ?? null,
        pgid: handle.pgid, leaseExpiresAt: null, branchName, worktreePath: workDir, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: assembled?.snapshotPath ?? null, summary: null, errorMessage: null, startedAt: now, finishedAt: null, createdAt: now,
      });
      this.control.sleepGuard?.acquire();
      sleepAcquired = true;
      if (this.#cancelledRuns.has(runId)) throw new Error('Worker launch was cancelled.');
      if (runOpts?.consumedFollowUpEventIds?.length) {
        this.stores.tasks.markFollowUpsConsumed(runOpts.consumedFollowUpEventIds, runId, 'consumed_by_next_run');
      }
      this.stores.ops.appendAudit({ taskId: task.id, runId, entryType: 'run_start', summary: `executor=${execId} profile=${task.workerProfile} cwd=${workDir}`, detail: { execId, workDir, branchName } });
      this.control.sse.broadcast({ type: 'timeline_updated', eventId: `run-started:${runId}`, taskId: task.id });
      this.control.watchdog?.recordRunStarted({ taskId: task.id, runId, taskTitle: task.title, executorId: execId, pgid: handle.pgid, phase: `执行中 (${execId})` });
      flight.consuming = this.#consumeEvents(task, runId, handle, allocated.release, budget, workDir, gitBaseline, projectRoots);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const handle = flight.handle;
      const stopping = handle && (this.#flights.holds(runId)
        ? this.#flights.stopFlight(flight, (owned, id) => this.#stopWorkspaceWorker(owned, id, true))
        : this.#stopWorkspaceWorker(handle, runId));
      const unconfirmed = stopping ? await stopping
        .then(() => false, () => Boolean(handle?.requiresStopConfirmation)) : false;
      await this.#flights.finishConsumption(runId, unconfirmed, this.runtime.bridge, () => {
        if (this.#activeHandles.get(task.id) === handle) this.#activeHandles.delete(task.id);
        if (sleepAcquired) this.control.sleepGuard?.release();
        this.runtime.bridge?.revokeCapability(runId);
        allocated?.release();
        try { this.#recordFailure(task, runId, execId, msg); }
        finally { this.#cleanupRunState(task.id, runId); }
      });
      if (unconfirmed && !flight.stopConfirmed) {
        try { recordRunProgressNote(this.stores.ops, this.control.sse, task.id, runId, new WorkerStopUnconfirmedError().message); }
        catch { console.warn(`Could not record the pending Worker stop for ${runId}.`); }
      }
    }
  }
  #recordScheduledOutcome(runId: string, taskId: string, ok: boolean, errorMessage?: string): void {
    if (!this.stores.ops) return;
    try {
      type Origin = { scheduleId: string; occurrenceKey: string };
      const origin = this.stores.ops.getKv<Origin | null>(`schedule.task_origin.${taskId}`) ?? this.stores.ops.getKv<Origin | null>(`schedule.run_origin.${runId}`);
      if (!origin?.scheduleId) return;
      this.stores.ops.setKv(`schedule.task_origin.${taskId}`, null);
      this.stores.ops.setKv(`schedule.run_origin.${runId}`, null);
      if (!ok && (this.#cancelledRuns.has(runId) || this.stores.tasks.getTask(taskId)?.status === 'cancelled')) return;
      if (ok) { this.stores.ops.resetScheduleFailures(origin.scheduleId, origin.occurrenceKey); return; }
      const res = this.stores.ops.recordScheduleFailure(origin.scheduleId, errorMessage || 'Worker failed', 3, origin.occurrenceKey);
      if (res.tripped) this.control.sse.recordLog('warn', 'scheduler', `定时任务 ${origin.scheduleId} 连续失败 3 次已自动熔断`, taskId);
    } catch { /* best-effort */ }
  }

  #recordFailure(task: Task, runId: string, executorId: string, error: string): void {
    this.#recordScheduledOutcome(runId, task.id, false, error);
    if (!this.#cancelledRuns.has(runId)) recordRunFailure(this.stores.tasks, this.stores.ops, this.control.sse, task, runId, executorId,
      cuaNeedsReview(this.stores.ops, task.id, runId) ? cuaReviewMessage : error);
  }

  async steer(taskId: string, instruction: string, expectedRunId?: string | null, eventId?: string): Promise<boolean> {
    if (expectedRunId !== undefined && (this.stores.tasks.getTask(taskId)?.activeRunId !== expectedRunId
      || this.#activeRunIds.get(taskId) !== expectedRunId)) return false;
    return forwardLiveInstruction(this.#activeHandles.get(taskId), this.runtime.config.piRpcBinary ? undefined : this.runtime.bridge, taskId, instruction, eventId);
  }

  #followUpDeps() {
    return {
      tasks: this.stores.tasks, ops: this.stores.ops, sse: this.control.sse, config: this.runtime.config, requireUnaccepted: Boolean(this.runtime.config.piRpcBinary),
      cancelTask: this.cancel.bind(this),
      startRun: this.startRun.bind(this), readPolicy: () => this.stores.settings?.getStored().approvalPolicy ?? 'ask' as const,
    };
  }
  supersedeAndRerun(taskId: string, instruction: string, followUpEventIds: string[] = [], expectedActiveRunId?: string | null, attachments?: UploadedAttachment[]) {
    return supersedeAndRerunTask(this.#followUpDeps(), taskId, instruction, followUpEventIds, expectedActiveRunId, attachments);
  }
  drainQueuedFollowUps(taskId: string, finishedRunId: string): void { drainQueuedFollowUps(this.#followUpDeps(), taskId, finishedRunId); }
  async resolveApproval(taskId: string, approvalId: string, decision: 'approved' | 'rejected', note?: string): Promise<boolean> {
    return forwardLiveApproval(this.#activeHandles.get(taskId), approvalId, decision, note);
  }
  #approvalDeps() {
    return { tasks: this.stores.tasks, projects: this.stores.projects, ops: this.stores.ops, sse: this.control.sse, artifactsDir: this.runtime.config.artifactsDir,
      watchdog: this.control.watchdog, alwaysOn: this.stores.alwaysOn, onNotify: this.control.onNotify };
  }
  async cancel(taskId: string, finalRunStatus: 'cancelled' | 'superseded' = 'cancelled', opts?: RunCancelOptions) {
    await this.#flights.withTaskGate(taskId, () => cancelWorkerRun({ tasks: this.stores.tasks, ops: this.stores.ops, sse: this.control.sse,
      alwaysOn: this.stores.alwaysOn, watchdog: this.control.watchdog, slots: this.#slots, activeRunIds: this.#activeRunIds, routingV3: Boolean(this.runtime.config.piRpcBinary),
      activeHandles: this.#activeHandles, cancelledRuns: this.#cancelledRuns, holds: id => this.#flights.holds(id),
      waitForLaunch: this.runtime.config.piRpcBinary ? id => this.#flights.waitForLaunch(id) : undefined,
      stop: (handle, id) => this.#stopWorkspaceWorker(handle, id),
    }, taskId, finalRunStatus, opts));
  }

  async #stopWorkspaceWorker(handle: ExecutorHandle, runId: string | null | undefined, strict = false): Promise<void> {
    if (runId && handle.requiresStopConfirmation) this.runtime.bridge?.revokeCapability(runId);
    await Promise.all([handle.cancel(), this.runtime.bridge?.stopExternalMcp(runId, strict)]);
    if (this.runtime.config.piRpcBinary) noteWorkspaceStopped(this.stores.ops, runId);
    if (runId) this.#flights.confirmStopped(runId);
  }
  async cancelAllActive(timeoutMs = 3000): Promise<void> {
    const count = await cancelWorkersForShutdown({ slots: this.#slots, activeHandles: this.#activeHandles,
      activeRunIds: this.#activeRunIds, cancelledRuns: this.#cancelledRuns }, timeoutMs);
    for (let i = 0; i < count; i += 1) this.control.sleepGuard?.release();
  }
  async #consumeEvents(task: Task, runId: string, handle: ExecutorHandle, releasePorts: () => void, budget: WorkerStepBudget, workDir: string, gitBaseline: GitRunBaseline | null, projectRoots: string[]): Promise<void> {
    const projectDeclarations: unknown[] = [];
    const openCalls = new Map<string, { toolName: string; argsPreview: string }>();
    const completedSteps: string[] = [];
    const telemetry = new RunTelemetryTracker();
    let completedNormally = false;
    let unconfirmedStop = false;
    const parkBudget = () => parkWorkerAtToolBudget(
      { tasks: this.stores.tasks, ops: this.stores.ops, sse: this.control.sse, artifactsDir: this.runtime.config.artifactsDir, alwaysOn: this.stores.alwaysOn }, task, runId, budget,
    );
    const publishProgress = (warning = false) => publishBudgetProgress(this.stores.tasks, this.control.sse, task, runId, budget, warning);

    const flushOpenCallsAsFailed = (error: string) => flushAbortedToolCalls(this.control.sse, this.stores.ops, task.id, runId, openCalls, error);
    const preserveDiff = () => persistRunGitDiffArtifacts({
      baseline: gitBaseline, workDir, artifactsDir: this.runtime.config.artifactsDir, taskId: task.id, runId,
      ownedWorktreeOnly: Boolean(this.runtime.config.piRpcBinary),
      insertArtifact: (artifact) => this.stores.tasks.insertArtifact(artifact),
    });
    const preserveFailedDiff = () => {
      const current = this.stores.tasks.getTask(task.id);
      if (this.runtime.config.piRpcBinary && current?.activeRunId === runId && current.status === 'running') preserveDiff();
    };

    try {
      for await (const rawEv of handle.events()) {
        if (this.#cancelledRuns.has(runId)) break;
        let ev = rawEv;
        if (rawEv.type === 'completed' || rawEv.type === 'approval_needed'
          || (this.runtime.config.piRpcBinary && rawEv.type !== 'usage' && rawEv.type !== 'steer_deferred')) {
          const current = this.stores.tasks.getTask(task.id);
          if (current?.activeRunId !== runId || current.status !== 'running') continue;
        }
        if (this.runtime.config.piRpcBinary && (rawEv.type === 'completed' || rawEv.type === 'failed')) noteWorkspaceStopped(this.stores.ops, runId);
        if (rawEv.type === 'completed') {
          if (cuaNeedsReview(this.stores.ops, task.id, runId)) ev = { type: 'failed', error: cuaReviewMessage };
          else if (!this.runtime.config.piRpcBinary) ev = maybeConvertBlockedToIntervention(rawEv.summary) ?? rawEv;
        }
        if (this.runtime.config.piRpcBinary && ev.type === 'project_check_preview') { preserveDiff(); continue; }
        if (ev.type === 'steer_deferred') {
          finishSteering(this.#followUpDeps(), { taskId: task.id, runId }, ev.eventIds);
        } else if (ev.type === 'session_bound') {
          this.stores.tasks.updateRunSessionRef(runId, ev.sessionRef);
        } else if (ev.type === 'text_delta') {
          const capturedBudget = budget.captureText(ev.text);
          if (capturedBudget) publishProgress();
          const committedNote = ev.committed && !capturedBudget ? ev.text.trim() : '';
          if (committedNote && !parseWorkerBudgetProgress(committedNote, true)) {
            recordRunProgressNote(this.stores.ops, this.control.sse, task.id, runId, committedNote);
          }
          this.control.watchdog?.recordRunActivity(task.id, { runId, outputChunk: ev.text });
          this.control.sse.broadcast({ type: 'run_delta', taskId: task.id, runId, text: ev.text });
        } else if (ev.type === 'progress_note') {
          const noteText = ev.text.trim();
          if (noteText && !parseWorkerBudgetProgress(noteText, true)) {
            recordRunProgressNote(this.stores.ops, this.control.sse, task.id, runId, noteText);
          }
        } else if (ev.type === 'budget_progress') {
          budget.captureReport(ev.progress);
          publishProgress();
        } else if (ev.type === 'tool_start') {
          if (!ev.executorEnvelope) budget.steps += 1;
          openCalls.set(ev.callId, { toolName: ev.toolName, argsPreview: ev.argsPreview });
          this.control.watchdog?.recordRunActivity(task.id, { runId, phase: `正在运行 ${ev.toolName}${ev.argsPreview ? `: ${ev.argsPreview.slice(0, 60)}` : ''}` });
          this.control.sse.broadcast(
            toRunToolSseMessage({ taskId: task.id, runId, callId: ev.callId, phase: 'start', toolName: ev.toolName, argsPreview: ev.argsPreview }),
          );
          const dailyUsd = this.stores.ops.dailySpendUsd(new Date(Date.now() - 86_400_000).toISOString());
          const verdict = checkBudget(
            { maxRunUsd: this.runtime.config.maxRunUsd, maxRunToolSteps: budget.limit, maxDailyUsd: this.runtime.config.maxDailyUsd },
            { runUsd: budget.spentUsd, runToolSteps: budget.steps, dailyUsd },
          );
          if (!verdict.ok && !(this.runtime.config.piRpcBinary && ev.executorEnvelope)) {
            await this.#stopWorkspaceWorker(handle, runId).catch((error: unknown) => console.warn(`[pegas-v2] budget stop could not cancel ${runId}:`, error));
            flushOpenCallsAsFailed(verdict.message);
            if (verdict.reason === 'run_steps' && !this.#cancelledRuns.has(runId)) parkBudget();
            else { preserveFailedDiff(); this.#recordFailure(task, runId, task.executorId, verdict.message); }
            return;
          }
          const warning = budget.takeWarning();
          if (warning) {
            publishProgress(true);
            void handle.steer(warning).catch((error: unknown) => console.warn(`[pegas-v2] budget warning for ${runId}:`, error));
          }
        } else if (ev.type === 'tool_end') {
          const started = openCalls.get(ev.callId);
          openCalls.delete(ev.callId);
          telemetry.recordToolResult(ev.ok);
          if (ev.ok) budget.recordObservation(started?.toolName ?? 'tool', ev.outputPreview);
          this.control.watchdog?.recordRunActivity(task.id, { runId, phase: `完成 ${started?.toolName ?? 'tool'} (${ev.ok ? 'ok' : 'err'})`, outputChunk: ev.outputPreview });
          if (completedSteps.length < 20) {
            completedSteps.push(`${started?.toolName ?? 'tool'} (${ev.ok ? 'ok' : 'err'}): ${(started?.argsPreview ?? '').slice(0, 80)}`);
          }
          this.control.sse.broadcast(toRunToolSseMessage({
            taskId: task.id, runId, callId: ev.callId, phase: 'end',
            toolName: started?.toolName ?? 'tool', argsPreview: started?.argsPreview ?? '',
            outputPreview: ev.outputPreview, exitCode: ev.exitCode ?? (ev.ok ? 0 : 1),
          }));
          this.stores.ops.appendAudit({
            taskId: task.id, runId, entryType: 'tool_call',
            summary: `${started?.toolName ?? 'tool'} ${started?.argsPreview ?? ''}`,
            detail: { ok: ev.ok, exitCode: ev.exitCode ?? (ev.ok ? 0 : 1), outputPreview: ev.outputPreview.slice(0, 400) },
          });
        } else if (ev.type === 'approval_needed') {
          recordWorkerApproval(this.#approvalDeps(), task, runId, ev, completedSteps);
          await this.#stopWorkspaceWorker(handle, runId);
          break;
        } else if (ev.type === 'artifact_produced') {
          recordRunArtifact(this.stores.tasks, task.id, runId, ev, projectDeclarations);
        } else if (ev.type === 'usage') {
          budget.spentUsd += ev.estimatedCostUsd ?? 0;
          telemetry.recordUsage(ev);
          this.stores.ops.recordUsage({
            source: 'executor', projectId: task.projectId, taskId: task.id, runId, executorId: task.executorId,
            provider: ev.provider, model: ev.model, inputTokens: ev.inputTokens, outputTokens: ev.outputTokens,
            cacheReadTokens: ev.cacheReadTokens, cacheWriteTokens: ev.cacheWriteTokens,
            estimatedCostUsd: ev.estimatedCostUsd ?? (this.runtime.config.piRpcBinary ? null : 0),
          });
        } else if (ev.type === 'completed') {
          const { markdown, projects } = parseProjectDelivery(ev.summary);
          const report = parseWorkerBudgetProgress(markdown, true);
          if (report && budget.steps > 0 && budget.steps >= budget.warningAt) {
            budget.captureReport(report);
            publishProgress();
            parkBudget();
            return;
          }
          preserveDiff();
          const { turnChecks, usageReceipt } = telemetry.finalize({ executorId: task.executorId, summary: markdown, toolSteps: budget.steps, budgetLimit: budget.limit });
          if (turnChecks.status !== 'pass') {
            this.stores.ops.appendAudit({ taskId: task.id, runId, entryType: 'turn_checks', summary: `Turn checks ${turnChecks.status}: ${turnChecks.checks.map((c) => c.code).join(', ')}`, detail: { turnChecks } });
          }
          const projectArtifacts = prepareRunProjects(this.stores.ops, task.id, runId, [...projectDeclarations, ...projects], projectRoots);
          const nowIso = publishWorkerDelivery(
            { tasks: this.stores.tasks, ops: this.stores.ops, sse: this.control.sse, alwaysOn: this.stores.alwaysOn, notify: (text) => this.control.onNotify?.('delivery', text) },
            { taskId: task.id, runId, markdown, turnChecks, usageReceipt, projectArtifacts },
          );
          if (!nowIso) continue;
          completedNormally = true;
          this.#recordScheduledOutcome(runId, task.id, true);
          writeProgressCheckpoint(this.runtime.config.artifactsDir, {
            taskId: task.id, runId, executorId: task.executorId, status: 'completed',
            completedSteps, remainingSteps: [], keyDecisions: [],
            blockedReason: null, pendingApprovalId: null, executorSessionRef: null, updatedAt: nowIso,
          });
        } else if (ev.type === 'failed') {
          flushOpenCallsAsFailed(ev.error);
          preserveFailedDiff();
          this.#recordFailure(task, runId, task.executorId, ev.error);
          return;
        }
      }
    } catch (err) {
      if (err instanceof WorkerStopUnconfirmedError) {
        unconfirmedStop = true;
        recordRunProgressNote(this.stores.ops, this.control.sse, task.id, runId, err.message);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      flushOpenCallsAsFailed(msg);
      preserveFailedDiff();
      this.#recordFailure(task, runId, task.executorId, msg);
    } finally {
      const release = () => {
        const wasCancelled = this.#cancelledRuns.has(runId);
        if (this.#activeHandles.get(task.id) === handle) this.#activeHandles.delete(task.id);
        this.#cleanupRunState(task.id, runId, false);
        this.control.watchdog?.recordRunEnded(task.id, runId);
        if (this.runtime.config.piRpcBinary) finishSteering(this.#followUpDeps(), { taskId: task.id, runId });
        this.runtime.bridge?.revokeCapability(runId);
        this.control.sleepGuard?.release();
        releasePorts();
        if (!this.#flights.holds(runId)) this.#slots.release(task.id, runId);
        if (completedNormally && !wasCancelled && !this.#slots.stopped) this.drainQueuedFollowUps(task.id, runId);
      };
      await this.#flights.finishConsumption(runId, unconfirmedStop, this.runtime.bridge, release);
    }
  }
}
