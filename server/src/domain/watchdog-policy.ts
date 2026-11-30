import type {
  DecisionContext,
  TaskLivenessHealth,
  TaskLivenessSnapshot,
  WatchdogReportMode,
} from '@pegas/contracts';

export const STALLED_RECOVERY_OPTIONS = [
  '继续等待 5 分钟',
  '发送纠偏指令',
  '中止并重跑',
  '改用 builtin 兜底重跑',
] as const;

export interface WatchdogReportDecision {
  health: TaskLivenessHealth;
  reportMode: WatchdogReportMode;
  watchdogNote: string;
  shouldEmitAmbient: boolean;
  shouldEscalateStalled: boolean;
}

export function defaultIsProcessAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function formatWatchdogDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  if (mins === 0) return `${rem} 秒`;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function decideWatchdogReport(input: {
  elapsedSec: number;
  lastActivityAgoSec: number;
  processAlive: boolean;
  leaseExpired: boolean;
  quietThresholdSec: number;
  stalledThresholdSec: number;
  ambientNoticeThresholdSec: number;
  ambientCooldownSec: number;
  nowMs: number;
  lastAmbientNoticeAtMs: number | null;
  stalledEscalatedAtMs: number | null;
  hasRecentPastAmbientNotice: boolean;
}): WatchdogReportDecision {
  const isStalled =
    !input.processAlive ||
    input.leaseExpired ||
    input.lastActivityAgoSec >= input.stalledThresholdSec;

  if (isStalled) {
    const reason = !input.processAlive
      ? '进程已失联（pgid 不可达）'
      : input.leaseExpired
        ? '执行租约已过期'
        : `已静默 ${formatWatchdogDuration(input.lastActivityAgoSec)}`;
    return {
      health: 'stalled',
      reportMode: 'escalate_stalled',
      watchdogNote: `疑似卡死：${reason}`,
      shouldEmitAmbient: false,
      shouldEscalateStalled: input.stalledEscalatedAtMs === null,
    };
  }

  if (input.lastActivityAgoSec >= input.quietThresholdSec) {
    const cooldownMs = input.ambientCooldownSec * 1000;
    const withinCooldown =
      input.lastAmbientNoticeAtMs !== null && input.nowMs - input.lastAmbientNoticeAtMs < cooldownMs;
    const shouldEmitAmbient =
      input.elapsedSec >= input.ambientNoticeThresholdSec &&
      !withinCooldown &&
      !input.hasRecentPastAmbientNotice;
    return {
      health: 'quiet',
      reportMode: 'ambient_update',
      watchdogNote: `已运行 ${formatWatchdogDuration(input.elapsedSec)} · 进程存活，最近输出于 ${formatWatchdogDuration(input.lastActivityAgoSec)} 前 · Watchdog 巡检正常`,
      shouldEmitAmbient,
      shouldEscalateStalled: false,
    };
  }

  return {
    health: 'healthy',
    reportMode: 'silent',
    watchdogNote: '巡检正常，任务活跃推进中',
    shouldEmitAmbient: false,
    shouldEscalateStalled: false,
  };
}

export function buildStalledDecisionContext(snapshot: TaskLivenessSnapshot, pgid: number | null): DecisionContext {
  const title = snapshot.taskTitle || snapshot.taskId;
  const statusHint = `进程${snapshot.processAlive ? '存活' : '已失联'}${snapshot.leaseExpired ? '，租约已过期' : ''}`;
  return {
    background: `任务「${title}」在步骤「${snapshot.currentPhase}」已静默 ${formatWatchdogDuration(snapshot.lastActivityAgoSec)}（累计耗时 ${formatWatchdogDuration(snapshot.elapsedSec)}，${statusHint}）。`,
    decision: '该后台任务疑似卡死或长时间阻塞，请选择下一步恢复策略。',
    impact: '选择「继续等待 5 分钟」不中断当前进程；「中止并重跑」或「改用 builtin 兜底重跑」将终止当前 Run 并基于已有上下文重新执行。',
    riskLevel: 'medium',
    recommendedOption: STALLED_RECOVERY_OPTIONS[0],
    options: [...STALLED_RECOVERY_OPTIONS],
    rawDetail: [
      `taskId=${snapshot.taskId} runId=${snapshot.runId} executor=${snapshot.executorId ?? 'unknown'} pgid=${pgid ?? 'none'}`,
      `processAlive=${String(snapshot.processAlive)} leaseExpired=${String(snapshot.leaseExpired)} lastActivityAgoSec=${snapshot.lastActivityAgoSec}`,
      snapshot.tailPreview ? `tail:\n${snapshot.tailPreview}` : 'tail: (无输出)',
    ].join('\n'),
  };
}
