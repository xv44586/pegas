import { randomUUID } from 'node:crypto';
import type { Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import { recordApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { writeProgressCheckpoint } from '../domain/progress-checkpoint.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { ExecutorEvent } from './adapter.js';

export function recordWorkerApproval(
  deps: {
    ops: OpsRepository; tasks: TaskRepository; sse: SseHub; artifactsDir: string;
    watchdog?: TaskWatchdog; alwaysOn?: AlwaysOnRepository;
    onNotify?: (kind: 'approval' | 'delivery', text: string) => void;
  },
  task: Task,
  runId: string,
  ev: Extract<ExecutorEvent, { type: 'approval_needed' }>,
  completedSteps: string[],
  operation?: { persist?: () => void; afterCommit: () => void; noticeTarget?: 'web' | 'all'; noticeTelegramAccount?: string },
): void {
  const nowIso = new Date().toISOString();
  const isCircuitTripped = Boolean(
    ev.circuitTripped || ev.summary.includes('[AUTO_GUARD_CIRCUIT]') || ev.summary.includes('AutoGuard') || ev.summary.includes('熔断'),
  );
  const cgEvId = isCircuitTripped ? `ev-${randomUUID().slice(0, 8)}` : null;
  const notifyPrefix = ev.actionKind === 'human_intervention' ? '🙋 需要人工介入' : '⚠ 权限审批请求';
  const notifyText = `${notifyPrefix} (${task.title})：${ev.summary}`;

  const { lock, executorSessionRef } = deps.ops.inTransaction(() => {
    const taskNow = deps.tasks.getTask(task.id);
    const run = deps.tasks.getRun(runId);
    if (taskNow?.status !== 'running' || taskNow.activeRunId !== runId || run?.taskId !== task.id || run.status !== 'running') {
      throw new HttpError(409, 'approval_run_changed', '当前执行轮次已变化，审批申请已失效。');
    }
    deps.ops.createApproval({
      id: ev.approvalId,
      taskId: task.id,
      runId,
      actionKind: ev.actionKind,
      summary: ev.summary,
      payloadPreview: ev.payloadPreview,
      status: 'pending',
      createdAt: nowIso,
    });
    const createdLock = recordApprovalLock(deps.ops, ev.approvalId, {
      actionKind: ev.actionKind,
      summary: ev.summary,
      payloadPreview: ev.payloadPreview,
    });
    deps.ops.appendAudit({
      taskId: task.id,
      runId,
      entryType: 'approval_requested',
      summary: ev.summary.slice(0, 300),
      detail: {
        approvalId: ev.approvalId,
        actionKind: ev.actionKind,
        circuitTripped: Boolean(ev.circuitTripped),
        payloadSha256: createdLock.sha256, executorSessionRef: run.executorSessionRef, completedSteps: completedSteps.slice(-12),
      },
    });
    if (!deps.tasks.finishRun(runId, 'waiting_approval', ev.summary, null)
        || !deps.tasks.updateTaskStatusIfActiveRun(task.id, 'waiting_approval', runId)) {
      throw new Error('Could not persist the Worker approval state.');
    }
    operation?.persist?.();
    if (cgEvId) {
      deps.tasks.insertTimelineEvent({
        id: cgEvId, taskId: task.id, runId, sourceChannel: 'web', externalMessageId: null,
        kind: 'auto_guard_circuit', content: ev.summary, steerConsumedByRunId: null,
        metadata: { approvalId: ev.approvalId, payloadPreview: ev.payloadPreview }, createdAt: nowIso,
      });
    }
    deps.alwaysOn?.enqueueOutbox({
      targetChannel: operation?.noticeTarget ?? 'all', priority: 'urgent', kind: 'approval_request', taskId: task.id, runId,
      timelineEventId: null, dedupeKey: `apr:${ev.approvalId}`, summaryText: notifyText,
      payload: { title: task.title, markdown: notifyText, actions: [], reminderTelegramAccount: operation?.noticeTelegramAccount },
    });
    return { lock: createdLock, executorSessionRef: run.executorSessionRef };
  });

  operation?.afterCommit();
  deps.watchdog?.recordRunActivity(task.id, { runId, phase: `等待人工审批: ${ev.summary.slice(0, 80)}` });
  try {
    writeProgressCheckpoint(deps.artifactsDir, {
      taskId: task.id, runId, executorId: task.executorId, status: 'parked_for_approval',
      completedSteps, remainingSteps: [ev.summary], keyDecisions: [],
      blockedReason: ev.summary, pendingApprovalId: ev.approvalId, approvalDigest: lock.sha256,
      executorSessionRef, updatedAt: nowIso,
    });
  } catch {
    console.warn(`[pegas] Approval checkpoint could not be projected for ${runId}.`);
  }
  if (cgEvId) {
    deps.sse.broadcast({ type: 'timeline_updated', eventId: cgEvId, taskId: task.id });
  }
  deps.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'waiting_approval' });
  deps.sse.broadcast({ type: 'approval_requested', approvalId: ev.approvalId, taskId: task.id, summary: ev.summary });
  if (!deps.alwaysOn) deps.onNotify?.('approval', notifyText);
}

export function parkedRunProgress(tasks: TaskRepository, taskId: string, previousRunId?: string): string | null {
  if (!previousRunId) return null;
  const entry = tasks.listAuditByTask(taskId, 100).find((row) => row.runId === previousRunId && (row.entryType === 'approval_requested' || row.entryType === 'worker_clarification'));
  if (!entry) return null;
  const label = entry.entryType === 'worker_clarification' ? '上次待澄清' : '上次审批请求';
  try {
    const parsed = JSON.parse(entry.detailJson) as { completedSteps?: unknown } | null;
    const steps = Array.isArray(parsed?.completedSteps) ? parsed.completedSteps.filter((step) => typeof step === 'string').slice(-12) : [];
    return [`${label}：${entry.summary}`, ...steps.map((step) => `已完成：${step}`)].join('\n');
  } catch {
    return `${label}：${entry.summary}`;
  }
}
