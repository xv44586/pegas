import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RunPriority, Task, WorkerSlotStatus } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { UploadedAttachment } from '../api/upload-and-telegram.js';
import type { LocalBridgeServer } from '../bridge/local-bridge.js';
import type { PegasConfig } from '../config.js';
import { checkBudget } from '../domain/budget-guard.js';
import { publishWorkerDelivery } from '../domain/conversation-delivery.js';
import { HttpError } from '../domain/errors.js';
import { finishSteering } from '../domain/steering-evidence.js';
import type { ContextAssembler } from '../domain/context-assembler.js';
import type { RoleProfileLoader } from '../domain/profile-loader.js';
import { parseProjectDelivery, projectArtifactRoots } from '../domain/project-artifacts.js';
import { writeProgressCheckpoint } from '../domain/progress-checkpoint.js';
import type { SettingsService } from '../domain/settings-service.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import { RunTelemetryTracker } from '../domain/turn-checks.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { ExecutorHandle } from './adapter.js';
import type { SleepGuard } from './caffeinate.js';
import type { PortAllocator } from './port-allocator.js';
import type { ExecutorRegistry } from './registry.js';
import { recordRunArtifact, prepareRunProjects } from './run-artifacts.js';
import { recordWorkerApproval } from './run-approval.js';
import { drainQueuedFollowUps, forwardLiveApproval, forwardLiveInstruction, supersedeAndRerunTask } from './run-followups.js';
import { assembleRunContext, maybeConvertBlockedToIntervention, recordRunCancellation, recordRunFailure, recordRunProgressNote, resolveExecutorLlmBinding, resolveExecutorStateDir, selectRunExecutor, type RunOptions } from './run-manager-helpers.js';
import { WorkerSlotScheduler } from './slot-scheduler.js';
import { flushAbortedToolCalls, toRunToolSseMessage } from './tool-result-parser.js';
import { captureGitBaseline, persistRunGitDiffArtifacts, type GitRunBaseline } from './git-diff-collector.js';
import { parkWorkerAtToolBudget, publishBudgetProgress } from './worker-budget-continuation.js';
import { parseWorkerBudgetProgress, WorkerStepBudget } from './worker-step-budget.js';
import type { WorktreeManager } from './worktree-manager.js';
import { noteWorkspaceStopped, prepareRunWorkspace, prepareWorkspaceControls, waitForParkedWorker } from './run-workspace.js';
import { claimDurableRun } from '../scheduler/approval-resume.js';

export class RunManager {
  readonly #activeHandles = new Map<string, ExecutorHandle>();
  readonly #activeRunIds = new Map<string, string>();
  readonly #cancelledRuns = new Set<string>();
  readonly #taskGates = new Map<string, Promise<void>>();
  readonly #slots: WorkerSlotScheduler;

  constructor(
    private readonly config: PegasConfig,
    private readonly projects: ProjectRepository,
    private readonly tasks: TaskRepository,
    private readonly ops: OpsRepository,
    private readonly executors: ExecutorRegistry,
    private readonly sse: SseHub,
    private readonly contextAssembler?: ContextAssembler,
    private readonly ports?: PortAllocator,
    private readonly worktrees?: WorktreeManager,
    private readonly sleepGuard?: SleepGuard,
    private readonly settings?: SettingsService,
    private readonly onNotify?: (kind: 'approval' | 'delivery', text: string) => void,
    private readonly alwaysOn?: AlwaysOnRepository,
    private readonly profiles?: RoleProfileLoader,
    private readonly bridge?: LocalBridgeServer,
    private readonly watchdog?: TaskWatchdog,
  ) {
    this.#slots = new WorkerSlotScheduler(config.maxConcurrentWorkers, 1);
  }

  activeCount(): number { return this.#activeHandles.size; }
  getSlotStatus(): WorkerSlotStatus { return this.#slots.status(); }
  hasActiveHandle(taskId: string): boolean { return this.#activeHandles.has(taskId); }

  async #withTaskGate<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#taskGates.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => { release = r; });
    const chain = prev.then(() => next);
    this.#taskGates.set(taskId, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#taskGates.get(taskId) === chain) this.#taskGates.delete(taskId);
    }
  }

  #cleanupRunState(taskId: string, runId: string, releaseSlot = true): void {
    if (this.#activeRunIds.get(taskId) === runId) this.#activeRunIds.delete(taskId);
    this.#cancelledRuns.delete(runId);
    if (releaseSlot) this.#slots.release(taskId, runId);
  }

  async startRun(task: Task, runId: string, instruction?: string, attachments?: UploadedAttachment[], priority: RunPriority = 'human', runOpts?: RunOptions): Promise<void> {
    if (this.config.piRpcBinary && runOpts?.resumeFromRunId && !await waitForParkedWorker(this.#approvalDeps(), task.id, runId, runOpts.resumeFromRunId,
      () => this.#slots.stopped)) return;
    const acquired = await this.#withTaskGate(task.id, async () => {
      if (this.#slots.stopped) return false;
      if (runOpts?.durableQueue) {
        const current = this.tasks.getTask(task.id);
        if (current?.status !== 'queued' || current.activeRunId !== runId || this.#slots.getActiveRunId(task.id) === runId) return false;
      }
      if (this.#activeHandles.has(task.id) || this.#slots.isActive(task.id)) {
        const prevRunId = this.#activeRunIds.get(task.id) ?? this.#slots.getActiveRunId(task.id) ?? undefined;
        if (prevRunId) this.#cancelledRuns.add(prevRunId);
        const prevHandle = this.#activeHandles.get(task.id);
        if (prevHandle) {
          this.#activeHandles.delete(task.id);
          await this.#stopWorkspaceWorker(prevHandle, prevRunId).catch(() => undefined);
        }
        if (prevRunId) this.#slots.release(task.id, prevRunId);
      }
      if (this.#slots.stopped) return false;
      if (!runOpts?.durableQueue) {
        this.tasks.writeAheadQueuedRun(task, runId, { parentRunId: runOpts?.parentRunId, triggerKind: runOpts?.triggerKind, triggerInstruction: runOpts?.triggerInstruction ?? instruction ?? null });
      }
      const slot = this.#slots.tryAcquire(task.id, runId, priority);
      if (!slot) {
        if (!runOpts?.durableQueue) this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'queued' });
        this.#slots.enqueue(task.id, runId, priority, () => {
          if (this.#cancelledRuns.has(runId)) {
            this.#cleanupRunState(task.id, runId);
            return;
          }
          if (!runOpts?.durableQueue) {
            this.tasks.updateTaskStatus(task.id, 'running');
            this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'running' });
          }
          void this.#executeRun(task, runId, instruction, attachments, runOpts);
        });
        return false;
      }
      if (!runOpts?.durableQueue) { this.#activeRunIds.set(task.id, runId); this.tasks.updateTaskStatus(task.id, 'running', runId); }
      return true;
    });
    if (acquired && !this.#slots.stopped) await this.#executeRun(task, runId, instruction, attachments, runOpts);
  }

  async #executeRun(task: Task, runId: string, instruction?: string, attachments?: UploadedAttachment[], runOpts?: RunOptions): Promise<void> {
    let allocated: { api: number; web: number; release: () => void } | null = null;
    let issuedCap = false;
    let sleepAcquired = false;
    let startedHandle: ExecutorHandle | null = null;
    let execId = task.executorId;
    try {
      if (runOpts?.durableQueue) {
        const claimed = claimDurableRun(this.ops, this.tasks, task.id, runId, runOpts.triggerKind);
        if (!claimed) {
          this.#cleanupRunState(task.id, runId);
          return;
        }
        this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'running' });
      }
      this.#activeRunIds.set(task.id, runId);
      const adapter = await selectRunExecutor(this.executors, execId, Boolean(this.config.piRpcBinary));
      if (this.#cancelledRuns.has(runId)) {
        this.#cleanupRunState(task.id, runId);
        return;
      }
      if (adapter.id !== execId) {
        execId = adapter.id;
        this.tasks.updateTaskExecutor(task.id, execId);
      }
      const workspace = await prepareRunWorkspace({
        task, runId, runOpts, tasks: this.tasks, projects: this.projects, ops: this.ops, worktrees: this.worktrees,
        homeDir: this.config.homeDir, candidateRoot: this.config.piRpcBinary ? this.config.worktreesDir : undefined,
      });
      if (!workspace || this.#cancelledRuns.has(runId) || this.tasks.getTask(task.id)?.activeRunId !== runId) {
        this.#cleanupRunState(task.id, runId);
        return;
      }
      const { workDir, branchName, project } = workspace;
      const gitBaseline = captureGitBaseline(workDir, Boolean(this.config.piRpcBinary), workspace.baseHead);
      const projectRoots = projectArtifactRoots(workDir, runOpts?.grantedDirs);
      allocated = this.ports ? this.ports.allocatePair() : { api: 4320, web: 4321, release: () => undefined };
      const budget = new WorkerStepBudget(runOpts?.maxToolSteps ?? this.config.maxRunToolSteps);
      const stopParkedRun = (failure?: string) => {
        if (failure && this.config.piRpcBinary) this.bridge?.revokeCapability(runId);
        const handle = startedHandle;
        if (handle) void this.#withTaskGate(task.id, async () => {
          await this.#stopWorkspaceWorker(handle, runId);
          if (failure) this.#recordFailure(task, runId, execId, failure);
        }).catch((error) => console.warn(`Could not complete parked Run cleanup ${runId}.`, error));
      };
      const { approvalPolicy, workspaceTools, attachmentTools, externalMcp, askClarification, decorate, editOutcome } = await prepareWorkspaceControls({
        config: this.config, ops: this.ops, bridge: this.bridge, workspace, task, runId, budget, attachments,
        readPolicy: () => this.settings?.getStored().approvalPolicy ?? 'ask',
        checkRunning: () => !this.#slots.stopped && !this.#cancelledRuns.has(runId),
        publishProgress: (text) => recordRunProgressNote(this.ops, this.sse, task.id, runId, text),
        approvals: { ledger: this.#approvalDeps(), stop: stopParkedRun },
      });
      const assembled = assembleRunContext({ config: this.config, ops: this.ops, tasks: this.tasks, alwaysOn: this.alwaysOn,
        contextAssembler: this.contextAssembler, profiles: this.profiles, task, runId, project, attachments,
        instruction: editOutcome ? [instruction, editOutcome].filter(Boolean).join('\n\n') : instruction,
        resumeFromRunId: runOpts?.resumeFromRunId, budgetInstruction: budget.instruction, attachmentCatalog: attachmentTools?.catalog });
      const executorStateDir = resolveExecutorStateDir(this.config.executorsDir ?? join(this.config.homeDir, 'executors'), execId, task.projectId);
      mkdirSync(executorStateDir, { recursive: true, mode: 0o700 });
      const capabilityFilePath = this.bridge?.issueCapability(runId, task.projectId, task.id,
        { requireLiveRun: Boolean(this.config.piRpcBinary), workspaceTools, attachmentTools, externalMcp, askClarification }) ?? this.config.tmpDir;
      issuedCap = Boolean(this.bridge);
      const mcpHubUrl = `http://${this.config.host}:${this.config.port}/mcp/hub/${runId}`;
      const now = new Date().toISOString();
      const worker = await adapter.startRun({
        runId, taskId: task.id, workerProfile: task.workerProfile,
        executionMode: task.executionMode ?? 'standard',
        workingDirectory: workDir, executorStateDir, llmBinding: resolveExecutorLlmBinding(this.settings),
        steeringEvidence: Boolean(this.config.piRpcBinary && this.bridge), canAskClarification: Boolean(askClarification),
        approvalPolicy, workspaceToolReceipt: workspaceTools ? (callId) => this.bridge?.getWorkspaceToolReceipt(runId, callId) : undefined,
        externalMcpReceipt: externalMcp ? (callId) => this.bridge?.getExternalMcpReceipt(runId, callId) : undefined,
        attachmentToolReceipt: attachmentTools ? (callId) => this.bridge?.getAttachmentToolReceipt(runId, callId) : undefined,
        workspaceAliases: workspaceTools ? workspace.externalAliases : undefined,
        grantedDirs: runOpts?.grantedDirs,
        allocatedPorts: { api: allocated.api, web: allocated.web },
        capabilityFilePath, mcpHubUrl, context: assembled.context,
        resumeSessionRef: runOpts?.resumeSessionRef ?? null,
        allowedConnectionIds: project?.allowedConnectionIds ?? [],
        managedToolsPath: this.config.toolsDir,
        budgetLimits: { maxUsd: this.config.maxRunUsd, maxToolSteps: budget.limit },
      });
      const handle = decorate?.(worker) ?? worker;
      startedHandle = handle;
      if (this.#cancelledRuns.has(runId)) {
        await this.#stopWorkspaceWorker(handle, runId).catch(() => undefined);
        if (issuedCap) this.bridge?.revokeCapability(runId);
        allocated.release();
        this.#cleanupRunState(task.id, runId);
        return;
      }
      this.#activeHandles.set(task.id, handle);
      this.sleepGuard?.acquire();
      sleepAcquired = true;
      this.tasks.insertRun({
        id: runId, taskId: task.id, executorId: execId, executionMode: task.executionMode ?? 'standard', status: 'running',
        parentRunId: runOpts?.parentRunId ?? null, triggerKind: runOpts?.triggerKind ?? 'initial', triggerInstruction: runOpts?.triggerInstruction ?? instruction ?? null,
        pgid: handle.pgid, leaseExpiresAt: null, branchName, worktreePath: workDir, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: assembled.snapshotPath, summary: null, errorMessage: null, startedAt: now, finishedAt: null, createdAt: now,
      });
      if (runOpts?.consumedFollowUpEventIds?.length) {
        this.tasks.markFollowUpsConsumed(runOpts.consumedFollowUpEventIds, runId, 'consumed_by_next_run');
      }
      this.ops.appendAudit({ taskId: task.id, runId, entryType: 'run_start', summary: `executor=${execId} profile=${task.workerProfile} cwd=${workDir}`, detail: { execId, workDir, branchName, mcpHubUrl } });
      this.sse.broadcast({ type: 'timeline_updated', eventId: `run-started:${runId}`, taskId: task.id });
      this.watchdog?.recordRunStarted({ taskId: task.id, runId, taskTitle: task.title, executorId: execId, pgid: handle.pgid, phase: `执行中 (${execId})` });
      void this.#consumeEvents(task, runId, handle, allocated.release, budget, workDir, gitBaseline, projectRoots);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (startedHandle) await startedHandle.cancel().catch(() => undefined); // Cleanup partially started handle on error
      if (this.#activeHandles.get(task.id) === startedHandle) this.#activeHandles.delete(task.id);
      if (sleepAcquired) this.sleepGuard?.release();
      if (issuedCap) this.bridge?.revokeCapability(runId);
      allocated?.release();
      this.#recordFailure(task, runId, execId, msg);
      this.#cleanupRunState(task.id, runId);
      console.error(`[pegas-v2] startRun failed (${task.id}/${runId}):`, msg);
    }
  }

  #recordFailure(task: Task, runId: string, executorId: string, error: string): void {
    if (!this.#cancelledRuns.has(runId)) recordRunFailure(this.tasks, this.ops, this.sse, task, runId, executorId, error);
  }

  async steer(taskId: string, instruction: string, expectedRunId?: string | null, eventId?: string): Promise<boolean> {
    if (expectedRunId !== undefined && (this.tasks.getTask(taskId)?.activeRunId !== expectedRunId
      || this.#activeRunIds.get(taskId) !== expectedRunId)) return false;
    return forwardLiveInstruction(this.#activeHandles.get(taskId), this.config.piRpcBinary ? undefined : this.bridge, taskId, instruction, eventId);
  }

  #followUpDeps() {
    return {
      tasks: this.tasks, ops: this.ops, sse: this.sse, config: this.config, requireUnaccepted: Boolean(this.config.piRpcBinary),
      cancelTask: this.cancel.bind(this),
      startRun: this.startRun.bind(this),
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
    return { tasks: this.tasks, projects: this.projects, ops: this.ops, sse: this.sse, artifactsDir: this.config.artifactsDir,
      watchdog: this.watchdog, alwaysOn: this.alwaysOn, onNotify: this.onNotify };
  }
  async cancel(taskId: string, finalRunStatus: 'cancelled' | 'superseded' = 'cancelled', opts?: { expectedRunId?: string | null; skipTaskStatusUpdate?: boolean; requireWaitingContinuation?: boolean; requireClarification?: boolean }): Promise<void> {
    await this.#withTaskGate(taskId, async () => {
      const task = this.tasks.getTask(taskId);
      if (opts?.requireClarification && (task?.status !== 'clarifying' || task.activeRunId !== opts.expectedRunId)) {
        throw new HttpError(409, 'worker_clarification_closed', '这项澄清已处理或已失效，请查看事项当前状态。');
      }
      if (opts?.requireWaitingContinuation && (task?.status !== 'waiting_continue' || task.activeRunId !== opts.expectedRunId)) {
        throw new HttpError(409, 'budget_decision_changed', '事项已离开此预算暂停轮次，请刷新后查看。');
      }
      if (!task || ['completed', 'failed', 'cancelled'].includes(task.status)) return;
      const activeRunId = opts?.expectedRunId !== undefined ? opts.expectedRunId : task.activeRunId;
      const liveRunId = this.#activeRunIds.get(taskId) ?? this.#slots.getActiveRunId(taskId);
      const canCancelHandle = opts?.expectedRunId === undefined || liveRunId === activeRunId;
      this.#slots.cancelQueued(taskId, opts?.expectedRunId);
      if (liveRunId && canCancelHandle) this.#cancelledRuns.add(liveRunId);
      const handle = this.#activeHandles.get(taskId);
      const confirmStop = canCancelHandle && handle?.requiresStopConfirmation;
      const wasClarifying = task.status === 'clarifying' && task.activeRunId === activeRunId;
      const cancellation = { tasks: this.tasks, ops: this.ops, taskId, runId: activeRunId, status: finalRunStatus,
        keepTaskStatus: Boolean(opts?.skipTaskStatusUpdate), decisions: wasClarifying ? this.alwaysOn : undefined };
      const cancelledWhileParked = wasClarifying && recordRunCancellation(cancellation);
      if (confirmStop) await this.#stopWorkspaceWorker(handle, liveRunId);
      const cancelled = wasClarifying ? cancelledWhileParked : recordRunCancellation(cancellation);
      if (cancelled) this.sse.broadcast({ type: 'task_updated', taskId, status: 'cancelled' });
      if (handle && canCancelHandle) {
        if (!confirmStop) await this.#stopWorkspaceWorker(handle, liveRunId).catch(() => undefined);
        if (this.#activeHandles.get(taskId) === handle) this.#activeHandles.delete(taskId);
      }
      if (liveRunId && canCancelHandle) this.#slots.release(taskId, liveRunId);
      this.watchdog?.recordRunEnded(taskId, activeRunId ?? undefined);
    });
  }

  async #stopWorkspaceWorker(handle: ExecutorHandle, runId: string | null | undefined): Promise<void> {
    await Promise.all([handle.cancel(), this.bridge?.stopExternalMcp(runId)]);
    if (this.config.piRpcBinary) noteWorkspaceStopped(this.ops, runId);
  }
  async cancelAllActive(timeoutMs = 3000): Promise<void> {
    this.#slots.stop();
    const entries = [...this.#activeHandles.entries()];
    for (const [taskId, runId] of this.#activeRunIds.entries()) {
      this.#cancelledRuns.add(runId); this.#slots.release(taskId, runId);
    }
    this.#activeHandles.clear(); this.#activeRunIds.clear();
    if (entries.length > 0) {
      const cancels = Promise.allSettled(entries.map(([taskId, h]) => h.cancel().catch((err: unknown) => console.warn(`[pegas-v2] shutdown cancel failed (${taskId}):`, err))));
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([cancels, new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, timeoutMs)); timer.unref?.(); })]);
      if (timer) clearTimeout(timer);
    }
    for (let i = 0; i < Math.max(1, entries.length); i += 1) this.sleepGuard?.release();
  }
  async #consumeEvents(task: Task, runId: string, handle: ExecutorHandle, releasePorts: () => void, budget: WorkerStepBudget, workDir: string, gitBaseline: GitRunBaseline | null, projectRoots: string[]): Promise<void> {
    const projectDeclarations: unknown[] = [];
    const openCalls = new Map<string, { toolName: string; argsPreview: string }>();
    const completedSteps: string[] = [];
    const telemetry = new RunTelemetryTracker();
    let completedNormally = false;
    const parkBudget = () => parkWorkerAtToolBudget(
      { tasks: this.tasks, ops: this.ops, sse: this.sse, artifactsDir: this.config.artifactsDir, alwaysOn: this.alwaysOn }, task, runId, budget,
    );
    const publishProgress = (warning = false) => publishBudgetProgress(this.tasks, this.sse, task, runId, budget, warning);

    const flushOpenCallsAsFailed = (error: string) => flushAbortedToolCalls(this.sse, this.ops, task.id, runId, openCalls, error);
    const preserveDiff = () => persistRunGitDiffArtifacts({
      baseline: gitBaseline, workDir, artifactsDir: this.config.artifactsDir, taskId: task.id, runId,
      ownedWorktreeOnly: Boolean(this.config.piRpcBinary),
      insertArtifact: (artifact) => this.tasks.insertArtifact(artifact),
    });
    const preserveFailedDiff = () => {
      const current = this.tasks.getTask(task.id);
      if (this.config.piRpcBinary && current?.activeRunId === runId && current.status === 'running') preserveDiff();
    };

    try {
      for await (const rawEv of handle.events()) {
        if (this.#cancelledRuns.has(runId)) break;
        let ev = rawEv;
        if (rawEv.type === 'completed' || rawEv.type === 'approval_needed'
          || (this.config.piRpcBinary && rawEv.type !== 'usage' && rawEv.type !== 'steer_deferred')) {
          const current = this.tasks.getTask(task.id);
          if (current?.activeRunId !== runId || current.status !== 'running') continue;
        }
        if (this.config.piRpcBinary && (rawEv.type === 'completed' || rawEv.type === 'failed')) noteWorkspaceStopped(this.ops, runId);
        if (rawEv.type === 'completed' && !this.config.piRpcBinary) ev = maybeConvertBlockedToIntervention(rawEv.summary) ?? rawEv;
        if (ev.type === 'steer_deferred') {
          finishSteering(this.#followUpDeps(), { taskId: task.id, runId }, ev.eventIds);
        } else if (ev.type === 'session_bound') {
          this.tasks.updateRunSessionRef(runId, ev.sessionRef);
        } else if (ev.type === 'text_delta') {
          const capturedBudget = budget.captureText(ev.text);
          if (capturedBudget) publishProgress();
          const committedNote = ev.committed && !capturedBudget ? ev.text.trim() : '';
          if (committedNote && !parseWorkerBudgetProgress(committedNote, true)) {
            recordRunProgressNote(this.ops, this.sse, task.id, runId, committedNote);
          }
          this.watchdog?.recordRunActivity(task.id, { runId, outputChunk: ev.text });
          this.sse.broadcast({ type: 'run_delta', taskId: task.id, runId, text: ev.text });
        } else if (ev.type === 'budget_progress') {
          budget.captureReport(ev.progress);
          publishProgress();
        } else if (ev.type === 'tool_start') {
          if (!ev.executorEnvelope) budget.steps += 1;
          openCalls.set(ev.callId, { toolName: ev.toolName, argsPreview: ev.argsPreview });
          this.watchdog?.recordRunActivity(task.id, { runId, phase: `正在运行 ${ev.toolName}${ev.argsPreview ? `: ${ev.argsPreview.slice(0, 60)}` : ''}` });
          this.sse.broadcast(
            toRunToolSseMessage({ taskId: task.id, runId, callId: ev.callId, phase: 'start', toolName: ev.toolName, argsPreview: ev.argsPreview }),
          );
          const dailyUsd = this.ops.dailySpendUsd(new Date(Date.now() - 86_400_000).toISOString());
          const verdict = checkBudget(
            { maxRunUsd: this.config.maxRunUsd, maxRunToolSteps: budget.limit, maxDailyUsd: this.config.maxDailyUsd },
            { runUsd: budget.spentUsd, runToolSteps: budget.steps, dailyUsd },
          );
          if (!verdict.ok && !(this.config.piRpcBinary && ev.executorEnvelope)) {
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
          this.watchdog?.recordRunActivity(task.id, { runId, phase: `完成 ${started?.toolName ?? 'tool'} (${ev.ok ? 'ok' : 'err'})`, outputChunk: ev.outputPreview });
          if (completedSteps.length < 20) {
            completedSteps.push(`${started?.toolName ?? 'tool'} (${ev.ok ? 'ok' : 'err'}): ${(started?.argsPreview ?? '').slice(0, 80)}`);
          }
          this.sse.broadcast(toRunToolSseMessage({
            taskId: task.id, runId, callId: ev.callId, phase: 'end',
            toolName: started?.toolName ?? 'tool', argsPreview: started?.argsPreview ?? '',
            outputPreview: ev.outputPreview, exitCode: ev.exitCode ?? (ev.ok ? 0 : 1),
          }));
          this.ops.appendAudit({
            taskId: task.id, runId, entryType: 'tool_call',
            summary: `${started?.toolName ?? 'tool'} ${started?.argsPreview ?? ''}`,
            detail: { ok: ev.ok, exitCode: ev.exitCode ?? (ev.ok ? 0 : 1), outputPreview: ev.outputPreview.slice(0, 400) },
          });
        } else if (ev.type === 'approval_needed') {
          recordWorkerApproval(this.#approvalDeps(), task, runId, ev, completedSteps);
          await this.#stopWorkspaceWorker(handle, runId);
          break;
        } else if (ev.type === 'artifact_produced') {
          recordRunArtifact(this.tasks, task.id, runId, ev, projectDeclarations);
        } else if (ev.type === 'usage') {
          budget.spentUsd += ev.estimatedCostUsd ?? 0;
          telemetry.recordUsage(ev);
          this.ops.recordUsage({
            source: 'executor', projectId: task.projectId, taskId: task.id, runId, executorId: task.executorId,
            provider: ev.provider, model: ev.model, inputTokens: ev.inputTokens, outputTokens: ev.outputTokens,
            cacheReadTokens: ev.cacheReadTokens, cacheWriteTokens: ev.cacheWriteTokens,
            estimatedCostUsd: ev.estimatedCostUsd ?? (this.config.piRpcBinary ? null : 0),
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
            this.ops.appendAudit({ taskId: task.id, runId, entryType: 'turn_checks', summary: `Turn checks ${turnChecks.status}: ${turnChecks.checks.map((c) => c.code).join(', ')}`, detail: { turnChecks } });
          }
          const projectArtifacts = prepareRunProjects(this.ops, task.id, runId, [...projectDeclarations, ...projects], projectRoots);
          const nowIso = publishWorkerDelivery(
            { tasks: this.tasks, ops: this.ops, sse: this.sse, alwaysOn: this.alwaysOn, notify: (text) => this.onNotify?.('delivery', text) },
            { taskId: task.id, runId, markdown, turnChecks, usageReceipt, projectArtifacts },
          );
          if (!nowIso) continue;
          completedNormally = true;
          writeProgressCheckpoint(this.config.artifactsDir, {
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
      const msg = err instanceof Error ? err.message : String(err);
      flushOpenCallsAsFailed(msg);
      preserveFailedDiff();
      this.#recordFailure(task, runId, task.executorId, msg);
    } finally {
      const wasCancelled = this.#cancelledRuns.has(runId);
      if (this.#activeHandles.get(task.id) === handle) this.#activeHandles.delete(task.id);
      this.#cleanupRunState(task.id, runId, false);
      this.watchdog?.recordRunEnded(task.id, runId);
      if (this.config.piRpcBinary) finishSteering(this.#followUpDeps(), { taskId: task.id, runId });
      const stoppingMcp = this.bridge?.stopExternalMcp(runId);
      if (stoppingMcp) await stoppingMcp;
      this.bridge?.revokeCapability(runId);
      this.sleepGuard?.release();
      releasePorts();
      this.#slots.release(task.id, runId);
      if (completedNormally && !wasCancelled && !this.#slots.stopped) this.drainQueuedFollowUps(task.id, runId);
    }
  }
}
