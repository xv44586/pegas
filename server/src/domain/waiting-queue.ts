import { ReminderApprovalPrefix, ReminderScheduleKind, type OutboxMessageRecord, type Task } from '@pegas/contracts';
import { canNotifyTelegramTask } from '../channels/telegram/account.js';
import { canSendTelegramWorkerQuestion } from '../channels/telegram/worker-clarification-notice.js';
import { canReviewReminder, isReminderApproval, reminderTicketKey } from '../executor/reminder-approval.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { ApprovalRecord, OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { listCurrentApprovalRequests } from './approval-lock.js';

export interface WaitingApprovalItem extends ApprovalRecord {
  payloadDigest?: string;
  approvalLockMissing?: true;
}

export interface WaitingScheduleItem {
  id: string;
  projectId: string | null;
  kind: string;
  title: string;
  cronOrRunAt: string;
  nextRunAt: string;
  dispatchMode: string;
}

export interface WaitingQueueSnapshot {
  generatedAt: string;
  totalCount: number;
  approvals: WaitingApprovalItem[];
  clarifications: Array<{ taskId: string; title: string; question: string }>;
  continuations: Array<{
    taskId: string;
    title: string;
    activeRunId: string | null;
    updatedAt: string;
  }>;
  schedules: WaitingScheduleItem[];
  schedulePage?: { index: number; hasNext: boolean };
  outbox: Array<{
    id: string;
    kind: OutboxMessageRecord['kind'];
    priority: OutboxMessageRecord['priority'];
    targetChannel: OutboxMessageRecord['targetChannel'];
    taskId: string | null;
    summaryText: string;
    status: OutboxMessageRecord['status'];
    deliverAfter: string;
  }>;
}

export function buildWaitingQueue(deps: {
  tasks: TaskRepository;
  ops?: OpsRepository;
  alwaysOn?: AlwaysOnRepository;
  telegramAccount?: string | null;
  telegramOwner?: string;
  schedulePage?: number;
}): WaitingQueueSnapshot {
  const { ops, tasks, telegramAccount, telegramOwner } = deps;
  const canViewTask = (taskId: string) => telegramAccount === undefined || !ops || canNotifyTelegramTask(ops, taskId, telegramAccount ?? '');
  const canReadQuestion = (taskId: string, runId: string) => telegramAccount === undefined
    || Boolean(ops && telegramAccount && telegramOwner && canViewTask(taskId)
      && canSendTelegramWorkerQuestion(ops, tasks, taskId, runId, telegramOwner, telegramAccount));
  const approvals: WaitingApprovalItem[] = ops
    ? listCurrentApprovalRequests(deps.tasks, ops).filter((approval) => approval.actionKind !== 'budget_override' && canViewTask(approval.taskId)
      && (telegramAccount === undefined || !isReminderApproval(approval.id) || canReviewReminder(ops, approval, telegramAccount)))
    : [];

  const activeTasks: Task[] = deps.tasks.listActiveTasks().filter(task => canViewTask(task.id));
  const clarifications = activeTasks.flatMap((task) => {
    const run = task.activeRunId && deps.tasks.getCurrentParkedRun(task, task.activeRunId, 'clarifying');
    return run && canReadQuestion(task.id, run.id)
      ? [{ taskId: task.id, title: task.title, question: run.summary ?? '请打开事项查看问题。' }] : [];
  });
  const continuations = activeTasks
    .filter((t) => t.status === 'waiting_continue')
    .map((t) => ({
      taskId: t.id,
      title: t.title,
      activeRunId: t.activeRunId,
      updatedAt: t.updatedAt,
    }));

  const page = deps.schedulePage;
  const size = page === undefined ? 50 : 8;
  const rows = ops?.listSchedules(page === undefined ? size : size + 1, {
    enabledOnly: true, telegramAccount, offset: page === undefined ? 0 : (page - 1) * size,
  }) ?? [];
  const schedules: WaitingScheduleItem[] = rows.slice(0, size)
    .map((s) => ({
      id: s.id,
      projectId: s.projectId,
      kind: s.kind,
      title: s.title,
      cronOrRunAt: s.cronOrRunAt,
      nextRunAt: s.nextRunAt,
      dispatchMode: s.dispatchMode,
    }));

  const outbox = (deps.alwaysOn?.listAllQueuedOutbox(50) ?? []).filter((o) => {
    if (telegramAccount === undefined) return true;
    if (o.kind === 'clarification_question' && o.taskId && o.runId) return canReadQuestion(o.taskId, o.runId);
    if (o.taskId && !canViewTask(o.taskId)) return false;
    const reminder = o.dedupeKey?.startsWith(`apr:${ReminderApprovalPrefix}`)
      || o.dedupeKey?.startsWith(`timer:${ReminderApprovalPrefix}`)
      || (o.kind === 'delivery_card' && o.runId && ops?.getKv(reminderTicketKey(o.runId)));
    if (!reminder) return true;
    return typeof telegramAccount === 'string' && o.payload.reminderTelegramAccount === telegramAccount;
  }).map((o) => ({
    id: o.id,
    kind: o.kind,
    priority: o.priority,
    targetChannel: o.targetChannel,
    taskId: o.taskId,
    summaryText: o.summaryText,
    status: o.status,
    deliverAfter: o.deliverAfter,
  }));

  return {
    generatedAt: new Date().toISOString(),
    totalCount: approvals.length + clarifications.length + continuations.length + schedules.length + outbox.length,
    clarifications,
    approvals,
    continuations,
    schedules,
    ...(page === undefined ? {} : { schedulePage: { index: page, hasNext: rows.length > size } }),
    outbox,
  };
}

export function formatWaitingSchedules(q: WaitingQueueSnapshot): string {
  const { schedulePage } = q;
  const lines = [schedulePage ? `定时计划 · 第 ${schedulePage.index} 页` : `**定时 / Follow-up（${q.schedules.length}）**`];
  for (const s of q.schedules) {
    const time = s.nextRunAt || s.cronOrRunAt;
    const title = schedulePage && s.title.length > 360 ? s.title.slice(0, 360) + '…' : s.title;
    const action = s.kind === ReminderScheduleKind ? '提醒'
      : s.kind === 'follow_up' && s.id.startsWith(ReminderApprovalPrefix) ? '后台跟进' : null;
    if (action) lines.push(`- ${action}：${title}（${time}）。取消：\`/cancel ${s.id}\``);
    else lines.push(`- \`${s.id}\` [${s.kind}] ${title}（下次：${time}）`);
  }
  if (!q.schedules.length) lines.push('本页没有启用的定时计划。');
  if (schedulePage?.hasNext) lines.push(`下一页：\`/waiting ${schedulePage.index + 1}\``);
  if (schedulePage && schedulePage.index > 1) lines.push(`上一页：\`/waiting ${schedulePage.index - 1}\``);
  return lines.join('\n');
}

export function formatWaitingQueueMarkdown(q: WaitingQueueSnapshot): string {
  if (q.totalCount === 0) {
    return '当前等待队列为空（无待审批、待答复、待续跑、启用中的定时任务或待发外发消息）。';
  }
  const lines: string[] = [q.schedulePage?.hasNext ? '当前等待队列' : `当前等待队列（共 ${q.totalCount} 项）：`];
  if (q.approvals.length > 0) {
    lines.push(`\n**待审批（${q.approvals.length}）**`);
    for (const a of q.approvals) {
      const lock = a.payloadDigest ? `摘要 ${a.payloadDigest.slice(0, 12)}` : '旧审批缺少可验证摘要';
      lines.push(`- \`${a.id}\` [${a.actionKind}] ${a.summary}（${lock}）`);
    }
  }
  if (q.clarifications.length > 0) {
    lines.push(`\n**待答复（${q.clarifications.length}）**`);
    for (const c of q.clarifications) lines.push(`- \`${c.taskId}\` ${c.title} · ${c.question}`);
  }
  if (q.continuations.length > 0) {
    lines.push(`\n**待续跑（${q.continuations.length}）**`);
    for (const c of q.continuations) {
      lines.push(`- \`${c.taskId}\` ${c.title}`);
    }
  }
  if (q.schedules.length > 0) {
    lines.push('\n' + formatWaitingSchedules(q));
  }
  if (q.outbox.length > 0) {
    lines.push(`\n**待发 Outbox（${q.outbox.length}）**`);
    for (const o of q.outbox) {
      lines.push(`- \`${o.id}\` [${o.priority}/${o.targetChannel}] ${o.summaryText.slice(0, 80)}`);
    }
  }
  return lines.join('\n');
}
