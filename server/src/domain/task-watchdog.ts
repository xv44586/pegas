import { randomUUID } from 'node:crypto';
import type { PastMessageDigest, Run, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { PrivacyMasker } from './privacy-masker.js';
import {
  buildStalledDecisionContext,
  decideWatchdogReport,
  defaultIsProcessAlive,
  STALLED_RECOVERY_OPTIONS,
  type WatchdogReportDecision,
} from './watchdog-policy.js';

export { buildStalledDecisionContext, decideWatchdogReport, defaultIsProcessAlive, type WatchdogReportDecision };

export interface TaskWatchdogDeps {
  tasks: TaskRepository;
  sse: SseHub;
  masker: PrivacyMasker;
  alwaysOn?: AlwaysOnRepository;
  ops?: OpsRepository;
}

export interface TaskWatchdogOptions {
  probeIntervalMs?: number;
  quietThresholdSec?: number;
  stalledThresholdSec?: number;
  ambientNoticeThresholdSec?: number;
  ambientCooldownSec?: number;
  nowFn?: () => number;
  isProcessAliveFn?: (pgid: number) => boolean;
}

export interface RunStartActivityInput {
  taskId: string;
  runId: string;
  taskTitle?: string;
  executorId?: string;
  pgid?: number | null;
  phase?: string;
  startedAtMs?: number;
}

export interface RunActivityUpdate {
  runId?: string;
  phase?: string;
  outputChunk?: string;
  pgid?: number | null;
  atMs?: number;
}

interface LiveRunActivity {
  taskId: string;
  runId: string;
  taskTitle?: string;
  executorId?: string;
  pgid: number | null;
  startedAtMs: number;
  lastActivityAtMs: number;
  currentPhase: string;
  tailLines: string[];
  lastAmbientNoticeAtMs: number | null;
  stalledEscalatedAtMs: number | null;
  stalledEpoch: number;
}

const MAX_TAIL_LINES = 5;
const MAX_LINE_LEN = 240;

function parseTimestampMs(iso: string | null | undefined, fallbackMs: number): number {
  if (!iso) return fallbackMs;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

export class TaskWatchdog {
  readonly #liveRuns = new Map<string, LiveRunActivity>();
  readonly #lastSnapshots = new Map<string, TaskLivenessSnapshot>();
  readonly #probeIntervalMs: number;
  readonly #quietThresholdSec: number;
  readonly #stalledThresholdSec: number;
  readonly #ambientNoticeThresholdSec: number;
  readonly #ambientCooldownSec: number;
  readonly #nowFn: () => number;
  readonly #isProcessAliveFn: (pgid: number) => boolean;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly deps: TaskWatchdogDeps,
    options: TaskWatchdogOptions = {},
  ) {
    this.#probeIntervalMs = options.probeIntervalMs ?? 60_000;
    this.#quietThresholdSec = options.quietThresholdSec ?? 90;
    this.#stalledThresholdSec = options.stalledThresholdSec ?? 300;
    this.#ambientNoticeThresholdSec = options.ambientNoticeThresholdSec ?? 600;
    this.#ambientCooldownSec = options.ambientCooldownSec ?? this.#ambientNoticeThresholdSec;
    this.#nowFn = options.nowFn ?? (() => Date.now());
    this.#isProcessAliveFn = options.isProcessAliveFn ?? defaultIsProcessAlive;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      try {
        this.probeAll();
      } catch (err) {
        console.error('[pegas-watchdog] periodic probe failed:', err);
      }
    }, this.#probeIntervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  recordRunStarted(input: RunStartActivityInput): void {
    const startedAtMs = input.startedAtMs ?? this.#nowFn();
    const phase = this.deps.masker.mask((input.phase ?? '正在初始化执行环境').trim() || '任务运行中').slice(0, 160);
    this.#liveRuns.set(input.taskId, {
      taskId: input.taskId,
      runId: input.runId,
      taskTitle: input.taskTitle,
      executorId: input.executorId,
      pgid: input.pgid ?? null,
      startedAtMs,
      lastActivityAtMs: startedAtMs,
      currentPhase: phase,
      tailLines: [],
      lastAmbientNoticeAtMs: null,
      stalledEscalatedAtMs: null,
      stalledEpoch: 0,
    });
  }

  recordRunActivity(taskId: string, update: RunActivityUpdate): void {
    const atMs = update.atMs ?? this.#nowFn();
    let entry = this.#liveRuns.get(taskId);
    if (!entry || (update.runId && entry.runId !== update.runId)) {
      entry = {
        taskId,
        runId: update.runId ?? entry?.runId ?? '',
        taskTitle: entry?.taskTitle,
        executorId: entry?.executorId,
        pgid: update.pgid ?? entry?.pgid ?? null,
        startedAtMs: atMs,
        lastActivityAtMs: atMs,
        currentPhase: '任务运行中',
        tailLines: [],
        lastAmbientNoticeAtMs: null,
        stalledEscalatedAtMs: null,
        stalledEpoch: 0,
      };
      this.#liveRuns.set(taskId, entry);
    }

    entry.lastActivityAtMs = atMs;
    if (entry.stalledEscalatedAtMs !== null) {
      entry.stalledEscalatedAtMs = null;
      entry.stalledEpoch += 1;
    }
    if (update.pgid !== undefined) entry.pgid = update.pgid;
    if (update.phase && update.phase.trim()) {
      entry.currentPhase = this.deps.masker.mask(update.phase.trim()).slice(0, 160);
    }
    if (update.outputChunk) {
      const nextLines = update.outputChunk
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => this.deps.masker.mask(line).slice(0, MAX_LINE_LEN));
      if (nextLines.length > 0) {
        entry.tailLines = [...entry.tailLines, ...nextLines].slice(-MAX_TAIL_LINES);
      }
    }
  }

  recordRunEnded(taskId: string, runId?: string): void {
    const existing = this.#liveRuns.get(taskId);
    if (!existing || !runId || existing.runId === runId) {
      this.#liveRuns.delete(taskId);
      this.#lastSnapshots.delete(taskId);
    }
  }

  evaluateSnapshot(taskId: string, nowMs?: number): TaskLivenessSnapshot | null {
    return this.#evaluateInternal(taskId, nowMs ?? this.#nowFn())?.snapshot ?? null;
  }

  probeTask(taskId: string, opts?: { force?: boolean; nowMs?: number }): TaskLivenessSnapshot | null {
    const nowMs = opts?.nowMs ?? this.#nowFn();
    const evaluated = this.#evaluateInternal(taskId, nowMs);
    if (!evaluated) {
      this.#lastSnapshots.delete(taskId);
      return null;
    }

    const { task, run, entry, snapshot, decision } = evaluated;
    this.#lastSnapshots.set(taskId, snapshot);
    this.deps.sse.broadcast({ type: 'run_liveness', snapshot });

    const persistedRunId = run ? run.id : null;
    if (decision.shouldEmitAmbient) {
      this.#emitAmbientNotice(task, entry, snapshot, persistedRunId, nowMs);
    } else if (decision.shouldEscalateStalled) {
      this.#emitStalledEscalation(task, entry, snapshot, persistedRunId, nowMs);
    }
    return snapshot;
  }

  probeAll(nowMs?: number): TaskLivenessSnapshot[] {
    const effectiveNow = nowMs ?? this.#nowFn();
    const activeTasks = this.deps.tasks
      .listActiveTasks()
      .filter((t) => t.status === 'running' || t.status === 'queued');
    const activeIds = new Set(activeTasks.map((t) => t.id));
    for (const trackedId of this.#liveRuns.keys()) {
      if (!activeIds.has(trackedId)) {
        this.#liveRuns.delete(trackedId);
        this.#lastSnapshots.delete(trackedId);
      }
    }
    const snapshots: TaskLivenessSnapshot[] = [];
    for (const task of activeTasks) {
      const snap = this.probeTask(task.id, { nowMs: effectiveNow });
      if (snap) snapshots.push(snap);
    }
    return snapshots;
  }

  listSnapshots(nowMs?: number): TaskLivenessSnapshot[] {
    const effectiveNow = nowMs ?? this.#nowFn();
    const activeTasks = this.deps.tasks
      .listActiveTasks()
      .filter((t) => t.status === 'running' || t.status === 'queued');
    const snapshots: TaskLivenessSnapshot[] = [];
    for (const task of activeTasks) {
      const snap = this.evaluateSnapshot(task.id, effectiveNow);
      if (snap) snapshots.push(snap);
    }
    return snapshots;
  }

  getSnapshot(taskId: string, nowMs?: number): TaskLivenessSnapshot | null {
    return this.evaluateSnapshot(taskId, nowMs);
  }

  #emitAmbientNotice(
    task: Task,
    entry: LiveRunActivity,
    snapshot: TaskLivenessSnapshot,
    persistedRunId: string | null,
    nowMs: number,
  ): void {
    entry.lastAmbientNoticeAtMs = nowMs;
    const summaryText = `[Watchdog] ${task.title}：${snapshot.watchdogNote ?? '长耗时运行中'}`;
    const evId = `ev-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date(nowMs).toISOString();
    this.deps.tasks.insertTimelineEvent({
      id: evId,
      taskId: task.id,
      runId: persistedRunId,
      sourceChannel: 'scheduler',
      externalMessageId: null,
      kind: 'task_card',
      content: summaryText,
      steerConsumedByRunId: null,
      metadata: { source: 'watchdog', reportMode: 'ambient_update', snapshot },
      createdAt: nowIso,
    });
    this.deps.sse.broadcast({ type: 'timeline_updated', eventId: evId, taskId: task.id });
    const bucket = Math.floor(nowMs / Math.max(1, this.#ambientCooldownSec * 1000));
    this.deps.alwaysOn?.enqueueOutbox({
      targetChannel: 'all',
      priority: 'normal',
      kind: 'followup_nudge',
      taskId: task.id,
      runId: persistedRunId,
      timelineEventId: evId,
      dedupeKey: `watchdog:ambient:${snapshot.runId}:${bucket}`,
      summaryText,
      payload: { title: task.title, markdown: summaryText, actions: [] },
    });
    if (persistedRunId) {
      this.deps.ops?.appendAudit({
        taskId: task.id,
        runId: persistedRunId,
        entryType: 'watchdog_ambient_update',
        summary: summaryText.slice(0, 300),
        detail: { snapshot },
      });
    }
  }

  #emitStalledEscalation(
    task: Task,
    entry: LiveRunActivity,
    snapshot: TaskLivenessSnapshot,
    persistedRunId: string | null,
    nowMs: number,
  ): void {
    entry.stalledEscalatedAtMs = nowMs;
    const decisionContext = buildStalledDecisionContext(snapshot, entry.pgid);
    const summaryText = `⚠ 任务疑似卡死 (${task.title})：${decisionContext.background}`;
    const markdown = [
      `**背景**：${decisionContext.background}`,
      `**决策**：${decisionContext.decision}（推荐：${decisionContext.recommendedOption ?? STALLED_RECOVERY_OPTIONS[0]}）`,
      `**影响**：${decisionContext.impact}`,
    ].join('\n');
    const evId = `ev-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date(nowMs).toISOString();
    this.deps.tasks.insertTimelineEvent({
      id: evId,
      taskId: task.id,
      runId: persistedRunId,
      sourceChannel: 'scheduler',
      externalMessageId: null,
      kind: 'task_card',
      content: summaryText,
      steerConsumedByRunId: null,
      metadata: { source: 'watchdog', reportMode: 'escalate_stalled', decisionContext, snapshot },
      createdAt: nowIso,
    });
    this.deps.sse.broadcast({ type: 'timeline_updated', eventId: evId, taskId: task.id });
    this.deps.alwaysOn?.enqueueOutbox({
      targetChannel: 'all',
      priority: 'urgent',
      kind: 'system_alert',
      taskId: task.id,
      runId: persistedRunId,
      timelineEventId: evId,
      dedupeKey: `watchdog:stalled:${snapshot.runId}:e${entry.stalledEpoch}`,
      summaryText,
      payload: {
        title: `⚠ 任务疑似卡死：${task.title}`,
        markdown,
        actions: [
          { label: STALLED_RECOVERY_OPTIONS[0], actionId: `watchdog_wait:${task.id}`, style: 'primary' },
          { label: STALLED_RECOVERY_OPTIONS[1], actionId: `watchdog_steer:${task.id}`, style: 'secondary' },
          { label: STALLED_RECOVERY_OPTIONS[2], actionId: `watchdog_rerun:${task.id}`, style: 'danger' },
          { label: STALLED_RECOVERY_OPTIONS[3], actionId: `watchdog_fallback:${task.id}`, style: 'secondary' },
        ],
      },
    });
    if (persistedRunId) {
      this.deps.ops?.appendAudit({
        taskId: task.id,
        runId: persistedRunId,
        entryType: 'watchdog_stalled_escalated',
        summary: summaryText.slice(0, 300),
        detail: { decisionContext, snapshot },
      });
    }
  }

  #hasRecentPastAmbientNotice(taskId: string, nowMs: number): boolean {
    if (!this.deps.alwaysOn) return false;
    const past: PastMessageDigest[] = this.deps.alwaysOn.listPastMessageDigests(15, taskId);
    const cooldownMs = this.#ambientCooldownSec * 1000;
    return past.some((item) => {
      if (item.taskId !== taskId || !item.summaryText.includes('[Watchdog]')) return false;
      const sentMs = parseTimestampMs(item.sentAt, 0);
      return sentMs > 0 && nowMs - sentMs < cooldownMs;
    });
  }

  #evaluateInternal(taskId: string, nowMs: number): {
    task: Task;
    run: Run | null;
    entry: LiveRunActivity;
    snapshot: TaskLivenessSnapshot;
    decision: WatchdogReportDecision;
  } | null {
    const task = this.deps.tasks.getTask(taskId);
    if (!task || (task.status !== 'running' && task.status !== 'queued')) return null;

    const runs = this.deps.tasks.listRunsByTask(taskId);
    const run =
      (task.activeRunId ? runs.find((r) => r.id === task.activeRunId) : undefined) ??
      runs.find((r) => r.status === 'running' || r.status === 'queued') ??
      runs[0] ??
      null;

    const runId = run?.id ?? task.activeRunId ?? 'pending';
    let entry = this.#liveRuns.get(taskId);
    if (!entry || (entry.runId && runId !== 'pending' && entry.runId !== runId)) {
      const startedAtMs = parseTimestampMs(run?.startedAt ?? run?.createdAt ?? task.createdAt, nowMs);
      const lastActivityAtMs = parseTimestampMs(run?.startedAt ?? task.updatedAt, startedAtMs);
      entry = {
        taskId: task.id,
        runId,
        taskTitle: task.title,
        executorId: run?.executorId ?? task.executorId,
        pgid: run?.pgid ?? null,
        startedAtMs,
        lastActivityAtMs,
        currentPhase: task.status === 'queued' ? '排队等待 Worker 槽位' : '任务运行中',
        tailLines: [],
        lastAmbientNoticeAtMs: null,
        stalledEscalatedAtMs: null,
        stalledEpoch: 0,
      };
      this.#liveRuns.set(taskId, entry);
    } else {
      if (!entry.runId || entry.runId === 'pending') entry.runId = runId;
      if (!entry.taskTitle) entry.taskTitle = task.title;
      if (!entry.executorId) entry.executorId = run?.executorId ?? task.executorId;
      if (entry.pgid === null && run?.pgid !== null && run?.pgid !== undefined) entry.pgid = run.pgid;
    }

    const effectivePgid = entry.pgid ?? run?.pgid ?? null;
    const processAlive = effectivePgid !== null ? this.#isProcessAliveFn(effectivePgid) : true;
    const leaseExpiresAtMs = run?.leaseExpiresAt ? Date.parse(run.leaseExpiresAt) : Number.NaN;
    const leaseExpired = Number.isFinite(leaseExpiresAtMs) && leaseExpiresAtMs <= nowMs;
    const elapsedSec = Math.max(0, Math.floor((nowMs - entry.startedAtMs) / 1000));
    const lastActivityAgoSec = Math.max(0, Math.floor((nowMs - entry.lastActivityAtMs) / 1000));

    const decision = decideWatchdogReport({
      elapsedSec,
      lastActivityAgoSec,
      processAlive,
      leaseExpired,
      quietThresholdSec: this.#quietThresholdSec,
      stalledThresholdSec: this.#stalledThresholdSec,
      ambientNoticeThresholdSec: this.#ambientNoticeThresholdSec,
      ambientCooldownSec: this.#ambientCooldownSec,
      nowMs,
      lastAmbientNoticeAtMs: entry.lastAmbientNoticeAtMs,
      stalledEscalatedAtMs: entry.stalledEscalatedAtMs,
      hasRecentPastAmbientNotice: this.#hasRecentPastAmbientNotice(task.id, nowMs),
    });

    const snapshot: TaskLivenessSnapshot = {
      taskId: task.id,
      runId: entry.runId,
      taskTitle: entry.taskTitle ?? task.title,
      executorId: entry.executorId ?? task.executorId,
      health: decision.health,
      elapsedSec,
      lastActivityAgoSec,
      currentPhase: entry.currentPhase,
      tailPreview: entry.tailLines.join('\n'),
      lastCheckedAt: new Date(nowMs).toISOString(),
      processAlive,
      leaseExpired,
      reportMode: decision.reportMode,
      watchdogNote: decision.watchdogNote,
    };

    return { task, run, entry, snapshot, decision };
  }
}
