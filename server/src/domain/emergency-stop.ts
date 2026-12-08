import { createHash, randomUUID } from 'node:crypto';
import type { SseHub } from '../api/sse-hub.js';
import type { LocalBridgeServer } from '../bridge/local-bridge.js';
import type { PegasConfig } from '../config.js';
import { projectCommandTicketKey, type ProjectCommandTicket } from '../executor/project-command-approval.js';
import { confirmProjectChecksStopped } from '../executor/project-checks.js';
import { processGroupExists } from '../executor/process-group.js';
import type { InterruptedRun } from '../executor/run-flights.js';
import type { RunManager } from '../executor/run-manager.js';
import { noteWorkspaceStopped } from '../executor/run-workspace.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { HttpError } from './errors.js';
import { cuaNeedsReview, cuaReviewMessage } from '../mcp/cua-receipt.js';
import { externalWriteNeedsReview, externalWriteReviewMessage } from '../mcp/external-write-approval.js';

const stateKey = 'ops.emergency_stop';
const interrupted = '全局急停已中断此轮。已完成的外部动作需先核对，再决定是否逐件重试。';
const confirmationTimeoutMs = 4_000;

function validProcessGroup(pgid: number | null | undefined): pgid is number {
  return typeof pgid === 'number' && Number.isSafeInteger(pgid) && pgid > 1 && pgid !== process.pid;
}

type StopState = {
  id: string; phase: 'stopping' | 'stopped' | 'stop_failed'; affected: InterruptedRun[];
  groupProof?: { groups: number[]; complete: boolean; toolGroupsComplete?: boolean };
};
type Dependencies = {
  ops: OpsRepository; tasks: TaskRepository; sse: SseHub; config: PegasConfig;
  runs: Pick<RunManager, 'pauseForEmergencyStop' | 'stopEmergencyRuns' | 'releaseEmergencyRuns' | 'resumeAfterEmergencyStop'>;
  bridge: Pick<LocalBridgeServer, 'pauseForEmergencyStop' | 'stopForEmergency' | 'resumeAfterEmergencyStop'
    | 'emergencyProcessGroups' | 'confirmStoppedForRecovery'>;
  restoreQueue: () => void;
};

export function readEmergencyStop(ops: OpsRepository) {
  return ops.getKv<StopState>(stateKey);
}

export function restoreEmergencyStop(ops: OpsRepository, tasks: TaskRepository, toolGroups: Array<number | undefined> = []): StopState | null {
  const saved = readEmergencyStop(ops);
  if (saved || process.platform === 'win32') return saved;
  const affected = tasks.listWorkerExitCandidates().flatMap(({ id, pgid, taskId }) => {
    if (!taskId || !validProcessGroup(pgid)) return [];
    if (processGroupExists(pgid)) return [{ runId: id, taskId, pgid }];
    noteWorkspaceStopped(ops, id);
    return [];
  });
  if (affected.length === 0 && toolGroups.length === 0) return null;
  const toolGroupsComplete = toolGroups.every(validProcessGroup);
  const groups = [...new Set([...affected.map(({ pgid }) => pgid), ...toolGroups.filter(validProcessGroup)])];
  // A database PID can identify a group to check, but does not authorize signalling it after restart.
  const state: StopState = { id: randomUUID(), phase: 'stop_failed', affected,
    groupProof: { groups, complete: toolGroupsComplete, toolGroupsComplete } };
  ops.setKv(stateKey, state);
  return state;
}

export class EmergencyStop {
  #state: StopState | null;
  #pending?: Promise<void>;
  #restartUnverified: boolean;
  #stopRevision = 0;

  constructor(private readonly deps: Dependencies) {
    this.#state = readEmergencyStop(deps.ops);
    this.#restartUnverified = Boolean(this.#state && this.#state.phase !== 'stopped');
    if (!this.#state) return;
    deps.bridge.pauseForEmergencyStop();
    deps.runs.pauseForEmergencyStop();
    if (this.#restartUnverified) this.#persist({ ...this.#state, phase: 'stop_failed' });
  }

  get paused() { return this.#state !== null; }

  status() {
    const phase = this.#state?.phase ?? 'running';
    const remotePending = this.#state?.affected.some(({ taskId, runId }) => externalWriteNeedsReview(this.deps.ops, taskId, runId));
    const message = phase === 'running' ? '队列正在运行。'
      : phase === 'stopping' ? '已暂停派发，正在确认执行端退出。'
      : phase === 'stopped' && remotePending ? '已确认本机执行端停止。待运行队列仍暂停，需在桌面恢复。'
      : phase === 'stopped' ? '已确认执行端停止。待运行队列仍暂停，需在桌面恢复。'
      : this.#restartUnverified ? '旧执行端未完成核验。队列保持暂停，请在桌面核对。'
      : '尚未确认所有执行端退出。队列保持暂停。';
    return { phase, message: remotePending ? `${message} 已发出的远程操作结果仍待核对。` : message, affectedRuns: this.#state?.affected.length ?? 0 };
  }

  stop(messageKey?: string) {
    const receiptKey = messageKey ? 'ops.emergency_stop.receipt.' + createHash('sha256').update(messageKey).digest('hex') : undefined;
    if (receiptKey && this.deps.ops.getKv(receiptKey)) return this.status();
    this.#stopRevision++;
    let stateToStop: StopState | undefined;
    if (this.#state?.phase !== 'stopped' && !this.#pending && !this.#restartUnverified) {
      this.deps.bridge.pauseForEmergencyStop();
      const affected = this.deps.runs.pauseForEmergencyStop();
      const toolGroups = this.deps.bridge.emergencyProcessGroups();
      const toolGroupsComplete = toolGroups.every(validProcessGroup);
      const candidates = [...affected.filter(run => !this.#checkOnlyRun(run)).map(run => run.pgid), ...toolGroups];
      const groups = candidates.filter(validProcessGroup);
      const complete = process.platform !== 'win32' && candidates.length === groups.length;
      stateToStop = { id: this.#state?.id ?? randomUUID(), phase: 'stopping', affected, groupProof: { groups, complete, toolGroupsComplete } };
      this.#state = stateToStop;
    }
    try {
      this.deps.ops.inTransaction(() => {
        if (receiptKey) this.deps.ops.insertKvIfAbsent(receiptKey, true);
        if (stateToStop) this.#persist(stateToStop);
      });
    } finally {
      if (stateToStop) {
        this.#pending = this.#stopProcesses(stateToStop)
          .catch(() => console.error('Could not persist emergency stop confirmation.'))
          .finally(() => { this.#pending = undefined; });
      }
    }
    return this.status();
  }

  async resumeWhenVerifiedFromDesktop(signal: AbortSignal, assertAvailable: () => void) {
    const revision = this.#stopRevision;
    signal.throwIfAborted();
    assertAvailable();
    await this.recheckFromDesktop();
    signal.throwIfAborted();
    assertAvailable();
    if (revision !== this.#stopRevision) throw new HttpError(409, 'resume_superseded', '已收到新的急停指令，队列保持暂停。');
    return this.resumeFromDesktop();
  }

  resumeFromDesktop() {
    if (!this.#state) return this.status();
    if (this.#state.phase !== 'stopped') throw new HttpError(409, 'stop_unconfirmed', this.status().message);
    this.deps.ops.deleteKv(stateKey);
    this.#state = null;
    this.deps.bridge.resumeAfterEmergencyStop();
    this.deps.runs.resumeAfterEmergencyStop();
    this.deps.restoreQueue();
    return this.status();
  }

  async recheckFromDesktop() {
    const state = this.#state;
    if (state?.phase !== 'stop_failed' || this.#pending) return;
    const groups = this.#recoveryGroups(state);
    if (!groups) throw new HttpError(409, 'stop_unconfirmed', this.status().message);
    try {
      await this.deps.bridge.confirmStoppedForRecovery();
    } catch {
      throw new HttpError(409, 'stop_unconfirmed', this.status().message);
    }
    if (groups.some(pid => processGroupExists(pid))) throw new HttpError(409, 'stop_unconfirmed', this.status().message);
    await confirmProjectChecksStopped(this.deps.config, this.deps.ops);
    if (this.#state === state) this.#finishStop({ ...state, groupProof: { ...state.groupProof, groups, complete: true } });
  }

  #checkOnlyRun({ runId, taskId, pgid }: InterruptedRun): boolean {
    // The durable project command ticket selects the continuation without a Pi process.
    return pgid == null && this.deps.ops.getKv<ProjectCommandTicket>(projectCommandTicketKey(runId))?.taskId === taskId;
  }

  #recoveryGroups(state: StopState): number[] | null {
    const proof = state.groupProof;
    if (!proof || process.platform === 'win32') return null;
    if (proof.complete) return proof.groups;
    if (!proof.toolGroupsComplete) return null;
    const workers = state.affected.filter(run => !this.#checkOnlyRun(run)).map(({ runId, taskId, pgid }) => {
      if (validProcessGroup(pgid)) return pgid;
      const run = this.deps.tasks.getRun(runId);
      return run?.taskId === taskId ? run.pgid : null;
    });
    return workers.every(validProcessGroup) ? [...new Set([...proof.groups, ...workers])] : null;
  }

  whenIdle() { return this.#pending; }

  #persist(state: StopState) {
    this.deps.ops.setKv(stateKey, state);
    this.#state = state;
  }

  async #stopProcesses(state: StopState) {
    const timer = setTimeout(() => {
      try { this.#persist({ ...state, phase: 'stop_failed' }); }
      catch { console.error('Could not persist the emergency stop timeout.'); }
    }, confirmationTimeoutMs).unref();
    try {
      const stopped = await Promise.allSettled([this.deps.runs.stopEmergencyRuns(), this.deps.bridge.stopForEmergency()]);
      if (stopped.some(result => result.status === 'rejected')) throw new Error('Execution resources are still held.');
      await confirmProjectChecksStopped(this.deps.config, this.deps.ops);
      this.#finishStop(state);
    } catch {
      this.#persist({ ...state, phase: 'stop_failed' });
    } finally {
      clearTimeout(timer);
    }
  }

  #finishStop(state: StopState) {
    const interruptedTasks: string[] = [];
    this.deps.ops.inTransaction(() => {
      for (const { runId, taskId } of state.affected) {
        noteWorkspaceStopped(this.deps.ops, runId);
        const review = externalWriteNeedsReview(this.deps.ops, taskId, runId) ? externalWriteReviewMessage
          : cuaNeedsReview(this.deps.ops, taskId, runId) ? cuaReviewMessage : null;
        const reason = review ? `全局急停已中断此轮。${review}` : interrupted;
        if (this.deps.tasks.getRun(runId)?.status === 'running' && this.deps.tasks.markRunFailed(runId, reason)) {
          this.deps.ops.appendAudit({ taskId, runId, entryType: 'emergency_interrupted', summary: reason, detail: { stopId: state.id } });
          interruptedTasks.push(taskId);
        }
      }
      this.#persist({ ...state, phase: 'stopped' });
    });
    this.#restartUnverified = false;
    this.deps.runs.releaseEmergencyRuns();
    for (const taskId of interruptedTasks) this.deps.sse.broadcast({ type: 'task_updated', taskId, status: 'failed' });
  }
}
