import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RunPriority, Task, WorkerSlotStatus } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { LocalBridgeServer } from '../bridge/local-bridge.js';
import type { PegasConfig } from '../config.js';
import { checkBudget } from '../domain/budget-guard.js';
import type { ContextAssembler } from '../domain/context-assembler.js';
import type { RoleProfileLoader } from '../domain/profile-loader.js';
import { readProgressCheckpoint, writeProgressCheckpoint } from '../domain/progress-checkpoint.js';
import type { SettingsService } from '../domain/settings-service.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { AssembledContext, ExecutorHandle } from './adapter.js';
import type { SleepGuard } from './caffeinate.js';
import type { PortAllocator } from './port-allocator.js';
import type { ExecutorRegistry } from './registry.js';
import {
  buildFallbackAssembledContext,
  resolveExecutorLlmBinding,
  resolveRunWorkDir,
} from './run-manager-helpers.js';
import { WorkerSlotScheduler } from './slot-scheduler.js';
import { toRunToolSseMessage } from './tool-result-parser.js';
import type { WorktreeManager } from './worktree-manager.js';

export class RunManager {
  readonly #activeHandles = new Map<string, ExecutorHandle>();
  readonly #activeRunIds = new Map<string, string>();
  readonly #cancelledRuns = new Set<string>();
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

  activeCount(): number {
    return this.#activeHandles.size;
  }

  getSlotStatus(): WorkerSlotStatus {
    return this.#slots.status();
  }

  hasActiveHandle(taskId: string): boolean {
    return this.#activeHandles.has(taskId);
  }

  async startRun(
    task: Task,
    runId: string,
    instruction?: string,
    attachments?: AssembledContext['attachments'],
    priority: RunPriority = 'human',
  ): Promise<void> {
    // Prevent concurrent double runs on the same taskId (P0-5)
    if (this.#activeHandles.has(task.id) || this.#slots.isActive(task.id)) {
      const prevRunId = this.#activeRunIds.get(task.id);
      if (prevRunId) this.#cancelledRuns.add(prevRunId);
      const prevHandle = this.#activeHandles.get(task.id);
      if (prevHandle) {
        this.#activeHandles.delete(task.id);
        await prevHandle.cancel().catch(() => undefined);
      }
      this.#slots.release(task.id, prevRunId);
    }

    const slot = this.#slots.tryAcquire(task.id, runId, priority);
    if (!slot) {
      this.tasks.updateTaskStatus(task.id, 'queued');
      this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'queued' });
      this.#slots.enqueue(task.id, runId, priority, () => {
        if (this.#cancelledRuns.has(runId)) {
          this.#slots.release(task.id, runId);
          return;
        }
        this.tasks.updateTaskStatus(task.id, 'running');
        this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'running' });
        void this.#executeRun(task, runId, instruction, attachments);
      });
      return;
    }
    await this.#executeRun(task, runId, instruction, attachments);
  }

  async #executeRun(task: Task, runId: string, instruction?: string, attachments?: AssembledContext['attachments']): Promise<void> {
    this.#activeRunIds.set(task.id, runId);
    let allocated: { api: number; web: number; release: () => void } | null = null;
    let issuedCap = false;
    let sleepAcquired = false;
    let startedHandle: ExecutorHandle | null = null;

    try {
      let execId = task.executorId;
      let adapter = this.executors.get(execId);
      const health = await adapter.healthCheck().catch(() => ({ ok: false, detail: 'healthcheck error' }));
      if (this.#cancelledRuns.has(runId)) {
        this.#slots.release(task.id, runId);
        return;
      }
      if (!health.ok && this.executors.listIds().includes('builtin')) {
        execId = 'builtin';
        adapter = this.executors.get('builtin');
        this.tasks.updateTaskExecutor(task.id, execId);
      }

      const project = task.projectId ? this.projects.getById(task.projectId) : null;
      const { workDir, branchName } = resolveRunWorkDir({
        task,
        project,
        homeDir: this.config.homeDir,
        worktrees: this.worktrees,
        runId,
      });

      allocated = this.ports ? this.ports.allocatePair() : { api: 4320, web: 4321, release: () => undefined };
      const mergedGoal = instruction
        ? (task.clarifiedGoal ? `${task.clarifiedGoal}\n\n[继续指令] ${instruction}` : instruction)
        : task.clarifiedGoal;
      const effectiveTask: Task = instruction ? { ...task, clarifiedGoal: mergedGoal } : task;
      const loadedProfile = this.profiles ? this.profiles.load(effectiveTask.workerProfile) : null;
      const progressMarkdown = readProgressCheckpoint(this.config.artifactsDir, task.id);
      const pastMessages = this.alwaysOn ? this.alwaysOn.listPastMessageDigests(15, task.id) : [];
      const upstreamDeliveries: AssembledContext['upstreamDeliveries'] = [];
      for (const upId of task.upstreamTaskIds ?? []) {
        const upTask = this.tasks.getTask(upId);
        const upRun = this.tasks.listRunsByTask(upId).find((r) => Boolean(r.summary));
        if (upTask && upRun?.summary) {
          upstreamDeliveries.push({
            taskId: upId,
            title: upTask.title,
            summary: upRun.summary.slice(0, 1200),
            artifactPaths: this.tasks.listArtifactsByTask(upId).map((a) => a.filePath),
          });
        }
      }
      if (task.reopenedCount > 0) {
        const prevRun = this.tasks.listRunsByTask(task.id).find((r) => r.id !== runId && (r.summary || r.errorMessage));
        if (prevRun) {
          upstreamDeliveries.push({
            taskId: task.id,
            title: `上轮执行结果 (${prevRun.id})`,
            summary: (prevRun.summary ?? prevRun.errorMessage ?? '').slice(0, 1200),
            artifactPaths: this.tasks.listArtifactsByTask(task.id).map((a) => a.filePath),
          });
        }
      }

      const assembled = this.contextAssembler
        ? this.contextAssembler.assembleAndFreeze({
            task: effectiveTask,
            runId,
            project,
            attachments,
            upstreamDeliveries,
            profile: loadedProfile,
            pastMessages,
            progressMarkdown,
          })
        : buildFallbackAssembledContext(effectiveTask, project, attachments, upstreamDeliveries);

      const executorStateDir = join(this.config.executorsDir ?? join(this.config.homeDir, 'executors'), execId);
      mkdirSync(executorStateDir, { recursive: true, mode: 0o700 });
      const llmBinding = resolveExecutorLlmBinding(this.settings);

      const capabilityFilePath = this.bridge ? this.bridge.issueCapability(runId, task.projectId, task.id) : this.config.tmpDir;
      issuedCap = Boolean(this.bridge);
      const mcpHubUrl = `http://${this.config.host}:${this.config.port}/mcp/hub/${runId}`;
      const maxToolSteps = loadedProfile ? Math.min(this.config.maxRunToolSteps, loadedProfile.meta.maxSteps) : this.config.maxRunToolSteps;

      const now = new Date().toISOString();
      const handle = await adapter.startRun({
        runId,
        taskId: task.id,
        workerProfile: effectiveTask.workerProfile,
        executionMode: effectiveTask.executionMode ?? 'standard',
        workingDirectory: workDir,
        executorStateDir,
        llmBinding,
        approvalPolicy: this.settings?.getStored().approvalPolicy ?? 'ask',
        allocatedPorts: { api: allocated.api, web: allocated.web },
        capabilityFilePath,
        mcpHubUrl,
        context: assembled.context,
        resumeSessionRef: null,
        allowedConnectionIds: project?.allowedConnectionIds ?? [],
        managedToolsPath: this.config.toolsDir,
        budgetLimits: { maxUsd: this.config.maxRunUsd, maxToolSteps },
      });
      startedHandle = handle;

      if (this.#cancelledRuns.has(runId)) {
        await handle.cancel().catch(() => undefined);
        if (issuedCap) this.bridge?.revokeCapability(runId);
        allocated.release();
        this.#slots.release(task.id, runId);
        return;
      }

      this.#activeHandles.set(task.id, handle);
      this.sleepGuard?.acquire();
      sleepAcquired = true;
      this.tasks.insertRun({
        id: runId,
        taskId: task.id,
        executorId: execId,
        executionMode: task.executionMode ?? 'standard',
        status: 'running',
        pgid: handle.pgid,
        leaseExpiresAt: null,
        branchName,
        worktreePath: workDir,
        worktreeCleanedAt: null,
        executorSessionRef: null,
        contextSnapshotPath: assembled.snapshotPath,
        summary: null,
        errorMessage: null,
        startedAt: now,
        finishedAt: null,
        createdAt: now,
      });

      this.ops.appendAudit({ taskId: task.id, runId, entryType: 'run_start', summary: `executor=${execId} profile=${effectiveTask.workerProfile} cwd=${workDir}`, detail: { execId, workDir, branchName, mcpHubUrl } });
      this.watchdog?.recordRunStarted({
        taskId: task.id,
        runId,
        taskTitle: task.title,
        executorId: execId,
        pgid: handle.pgid,
        phase: `执行中 (${execId})`,
      });
      void this.#consumeEvents(task, runId, handle, allocated.release);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (startedHandle) await startedHandle.cancel().catch(() => undefined);
      if (this.#activeHandles.get(task.id) === startedHandle) this.#activeHandles.delete(task.id);
      if (sleepAcquired) this.sleepGuard?.release();
      if (issuedCap) this.bridge?.revokeCapability(runId);
      allocated?.release();
      if (!this.#cancelledRuns.has(runId)) {
        this.tasks.updateTaskStatus(task.id, 'failed');
        this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'failed' });
      }
      if (this.#activeRunIds.get(task.id) === runId) this.#activeRunIds.delete(task.id);
      this.#slots.release(task.id, runId);
      console.error(`[pegas-v2] startRun failed (${task.id}/${runId}):`, msg);
    }
  }

  async steer(taskId: string, instruction: string): Promise<boolean> {
    this.bridge?.enqueueSteer(taskId, instruction);
    const handle = this.#activeHandles.get(taskId);
    if (!handle) return false;
    await handle.steer(instruction);
    return true;
  }

  async resolveApproval(taskId: string, approvalId: string, decision: 'approved' | 'rejected', note?: string): Promise<boolean> {
    const handle = this.#activeHandles.get(taskId);
    if (!handle) return false;
    await handle.resolveApproval(approvalId, decision, note);
    return true;
  }

  async cancel(taskId: string): Promise<void> {
    this.#slots.cancelQueued(taskId);
    const activeRunId = this.#activeRunIds.get(taskId);
    if (activeRunId) {
      this.#cancelledRuns.add(activeRunId);
      this.tasks.finishRun(activeRunId, 'cancelled', null, 'Cancelled by user.');
    }
    const handle = this.#activeHandles.get(taskId);
    if (handle) {
      await handle.cancel().catch(() => undefined);
      this.#activeHandles.delete(taskId);
    }
    this.#slots.release(taskId, activeRunId);
    this.watchdog?.recordRunEnded(taskId, activeRunId);
    this.tasks.updateTaskStatus(taskId, 'cancelled');
    this.sse.broadcast({ type: 'task_updated', taskId, status: 'cancelled' });
  }

  async #consumeEvents(task: Task, runId: string, handle: ExecutorHandle, releasePorts: () => void): Promise<void> {
    const callArgs = new Map<string, { toolName: string; argsPreview: string }>();
    const openCalls = new Map<string, { toolName: string; argsPreview: string }>();
    const completedSteps: string[] = [];
    let runUsd = 0;
    let runToolSteps = 0;

    const flushOpenCallsAsFailed = (errMsg: string) => {
      for (const [cid, meta] of openCalls.entries()) {
        this.sse.broadcast(
          toRunToolSseMessage({
            taskId: task.id, runId, callId: cid, phase: 'end',
            toolName: meta.toolName, argsPreview: meta.argsPreview,
            outputPreview: errMsg, exitCode: 1,
          }),
        );
        this.ops.appendAudit({
          taskId: task.id, runId, entryType: 'tool_call',
          summary: `${meta.toolName} ${meta.argsPreview} [aborted]`,
          detail: { ok: false, exitCode: 1, outputPreview: errMsg.slice(0, 400) },
        });
      }
      openCalls.clear();
    };

    try {
      for await (const ev of handle.events()) {
        if (ev.type === 'text_delta') {
          this.watchdog?.recordRunActivity(task.id, { runId, outputChunk: ev.text });
          this.sse.broadcast({ type: 'run_delta', taskId: task.id, runId, text: ev.text });
        } else if (ev.type === 'tool_start') {
          runToolSteps += 1;
          callArgs.set(ev.callId, { toolName: ev.toolName, argsPreview: ev.argsPreview });
          openCalls.set(ev.callId, { toolName: ev.toolName, argsPreview: ev.argsPreview });
          this.watchdog?.recordRunActivity(task.id, { runId, phase: `正在运行 ${ev.toolName}${ev.argsPreview ? `: ${ev.argsPreview.slice(0, 60)}` : ''}` });
          this.sse.broadcast(
            toRunToolSseMessage({ taskId: task.id, runId, callId: ev.callId, phase: 'start', toolName: ev.toolName, argsPreview: ev.argsPreview }),
          );
          const dailyUsd = this.ops.dailySpendUsd(new Date(Date.now() - 86_400_000).toISOString());
          const verdict = checkBudget(
            { maxRunUsd: this.config.maxRunUsd, maxRunToolSteps: this.config.maxRunToolSteps, maxDailyUsd: this.config.maxDailyUsd },
            { runUsd, runToolSteps, dailyUsd },
          );
          if (!verdict.ok) {
            await handle.cancel();
            flushOpenCallsAsFailed(verdict.message);
            this.tasks.finishRun(runId, 'failed', null, verdict.message);
            this.tasks.updateTaskStatus(task.id, 'failed');
            this.ops.appendAudit({ taskId: task.id, runId, entryType: 'run_failed', summary: verdict.message.slice(0, 300), detail: { error: verdict.message } });
            this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'failed' });
            return;
          }
        } else if (ev.type === 'tool_end') {
          const started = callArgs.get(ev.callId);
          openCalls.delete(ev.callId);
          this.watchdog?.recordRunActivity(task.id, {
            runId,
            phase: `完成 ${started?.toolName ?? 'tool'} (${ev.ok ? 'ok' : 'err'})`,
            outputChunk: ev.outputPreview,
          });
          if (completedSteps.length < 20) {
            completedSteps.push(`${started?.toolName ?? 'tool'} (${ev.ok ? 'ok' : 'err'}): ${(started?.argsPreview ?? '').slice(0, 80)}`);
          }
          this.sse.broadcast(
            toRunToolSseMessage({
              taskId: task.id,
              runId,
              callId: ev.callId,
              phase: 'end',
              toolName: started?.toolName ?? 'tool',
              argsPreview: started?.argsPreview ?? '',
              outputPreview: ev.outputPreview,
              exitCode: ev.exitCode ?? (ev.ok ? 0 : 1),
            }),
          );
          this.ops.appendAudit({
            taskId: task.id,
            runId,
            entryType: 'tool_call',
            summary: `${started?.toolName ?? 'tool'} ${started?.argsPreview ?? ''}`,
            detail: { ok: ev.ok, exitCode: ev.exitCode ?? (ev.ok ? 0 : 1), outputPreview: ev.outputPreview.slice(0, 400) },
          });
        } else if (ev.type === 'approval_needed') {
          const nowIso = new Date().toISOString();
          this.watchdog?.recordRunActivity(task.id, { runId, phase: `等待人工审批: ${ev.summary.slice(0, 80)}` });
          this.ops.createApproval({
            id: ev.approvalId,
            taskId: task.id,
            runId,
            actionKind: ev.actionKind,
            summary: ev.summary,
            payloadPreview: ev.payloadPreview,
            status: 'pending',
            createdAt: nowIso,
          });
          this.ops.appendAudit({ taskId: task.id, runId, entryType: 'approval_requested', summary: ev.summary.slice(0, 300), detail: { approvalId: ev.approvalId, actionKind: ev.actionKind, circuitTripped: Boolean(ev.circuitTripped) } });
          this.tasks.finishRun(runId, 'waiting_approval', ev.summary, null);
          this.tasks.updateTaskStatus(task.id, 'waiting_approval');
          writeProgressCheckpoint(this.config.artifactsDir, {
            taskId: task.id, runId, executorId: task.executorId, status: 'parked_for_approval',
            completedSteps, remainingSteps: [ev.summary], keyDecisions: [],
            blockedReason: ev.summary, pendingApprovalId: ev.approvalId, executorSessionRef: null, updatedAt: nowIso,
          });
          if (ev.circuitTripped || ev.summary.includes('[AUTO_GUARD_CIRCUIT]') || ev.summary.includes('AutoGuard') || ev.summary.includes('熔断')) {
            const cgEvId = `ev-${randomUUID().slice(0, 8)}`;
            this.tasks.insertTimelineEvent({
              id: cgEvId, taskId: task.id, runId, sourceChannel: 'web', externalMessageId: null,
              kind: 'auto_guard_circuit', content: ev.summary, steerConsumedByRunId: null,
              metadata: { approvalId: ev.approvalId, payloadPreview: ev.payloadPreview }, createdAt: nowIso,
            });
            this.sse.broadcast({ type: 'timeline_updated', eventId: cgEvId, taskId: task.id });
          }
          const notifyText = `⚠ 权限审批请求 (${task.title})：${ev.summary}`;
          this.alwaysOn?.enqueueOutbox({ targetChannel: 'all', priority: 'urgent', kind: 'approval_request', taskId: task.id, runId, timelineEventId: null, dedupeKey: `apr:${ev.approvalId}`, summaryText: notifyText, payload: { title: task.title, markdown: notifyText, actions: [] } });
          this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'waiting_approval' });
          this.sse.broadcast({ type: 'approval_requested', approvalId: ev.approvalId, taskId: task.id, summary: ev.summary });
          if (!this.alwaysOn) this.onNotify?.('approval', notifyText);
          // True Park-and-Resume: immediately cancel handle and break to release Worker slot
          await handle.cancel();
          break;
        } else if (ev.type === 'artifact_produced') {
          this.tasks.insertArtifact({
            id: `art-${randomUUID().slice(0, 8)}`,
            taskId: task.id,
            runId,
            kind: ev.kind,
            title: ev.title,
            filePath: ev.filePath,
            mimeType: ev.mimeType,
            createdAt: new Date().toISOString(),
          });
        } else if (ev.type === 'usage') {
          runUsd += ev.estimatedCostUsd ?? 0;
          this.ops.recordUsage({
            source: 'executor',
            projectId: task.projectId,
            taskId: task.id,
            runId,
            executorId: task.executorId,
            provider: ev.provider,
            model: ev.model,
            inputTokens: ev.inputTokens,
            outputTokens: ev.outputTokens,
            cacheReadTokens: ev.cacheReadTokens,
            cacheWriteTokens: ev.cacheWriteTokens,
            estimatedCostUsd: ev.estimatedCostUsd ?? 0,
          });
        } else if (ev.type === 'completed') {
          if (this.#cancelledRuns.has(runId)) break;
          const nowIso = new Date().toISOString();
          this.tasks.finishRun(runId, 'succeeded', ev.summary, null);
          this.tasks.updateTaskStatus(task.id, 'completed');
          writeProgressCheckpoint(this.config.artifactsDir, {
            taskId: task.id, runId, executorId: task.executorId, status: 'completed',
            completedSteps, remainingSteps: [], keyDecisions: [],
            blockedReason: null, pendingApprovalId: null, executorSessionRef: null, updatedAt: nowIso,
          });
          const evId = `ev-${randomUUID().slice(0, 8)}`;
          this.tasks.insertTimelineEvent({
            id: evId, taskId: task.id, runId, sourceChannel: 'web', externalMessageId: null,
            kind: 'delivery_card', content: ev.summary, steerConsumedByRunId: null, metadata: { title: task.title }, createdAt: nowIso,
          });
          const deliveryText = `✅ 任务完成 (${task.title})：${ev.summary.slice(0, 200)}`;
          this.alwaysOn?.enqueueOutbox({ targetChannel: 'all', priority: 'normal', kind: 'delivery_card', taskId: task.id, runId, timelineEventId: evId, dedupeKey: `deliv:${runId}`, summaryText: deliveryText, payload: { title: task.title, markdown: ev.summary, actions: [] } });
          this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'completed' });
          this.sse.broadcast({ type: 'timeline_updated', eventId: evId, taskId: task.id });
          if (!this.alwaysOn) this.onNotify?.('delivery', deliveryText);
        } else if (ev.type === 'failed') {
          flushOpenCallsAsFailed(ev.error);
          this.tasks.finishRun(runId, 'failed', null, ev.error);
          this.tasks.updateTaskStatus(task.id, 'failed');
          this.ops.appendAudit({ taskId: task.id, runId, entryType: 'run_failed', summary: ev.error.slice(0, 300), detail: { error: ev.error } });
          this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'failed' });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      flushOpenCallsAsFailed(msg);
      this.tasks.finishRun(runId, 'failed', null, msg);
      this.tasks.updateTaskStatus(task.id, 'failed');
      this.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'failed' });
    } finally {
      if (this.#activeHandles.get(task.id) === handle) this.#activeHandles.delete(task.id);
      if (this.#activeRunIds.get(task.id) === runId) this.#activeRunIds.delete(task.id);
      this.watchdog?.recordRunEnded(task.id, runId);
      this.bridge?.revokeCapability(runId);
      this.sleepGuard?.release();
      releasePorts();
      this.#slots.release(task.id, runId);
      this.#cancelledRuns.delete(runId);
    }
  }
}
