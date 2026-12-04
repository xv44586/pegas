import type { OutboxMessageRecord, Task } from '@pegas/contracts';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { ApprovalRecord, OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { computeApprovalDigest, getApprovalLock } from './approval-lock.js';

export interface WaitingApprovalItem extends ApprovalRecord {
  payloadDigest: string;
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
  continuations: Array<{
    taskId: string;
    title: string;
    activeRunId: string | null;
    updatedAt: string;
  }>;
  schedules: WaitingScheduleItem[];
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
}): WaitingQueueSnapshot {
  const pendingApprovals = (deps.ops?.listPendingApprovals() ?? []).filter(
    (a) => a.actionKind !== 'budget_override'
      && deps.tasks.getCurrentParkedRun(deps.tasks.getTask(a.taskId), a.runId, 'waiting_approval'),
  );
  const approvals: WaitingApprovalItem[] = pendingApprovals.map((a) => {
    const locked = deps.ops ? getApprovalLock(deps.ops, a.id) : null;
    const payloadDigest = locked?.sha256 ?? computeApprovalDigest(a);
    return { ...a, payloadDigest };
  });

  const activeTasks: Task[] = deps.tasks.listActiveTasks();
  const continuations = activeTasks
    .filter((t) => t.status === 'waiting_continue')
    .map((t) => ({
      taskId: t.id,
      title: t.title,
      activeRunId: t.activeRunId,
      updatedAt: t.updatedAt,
    }));

  const schedules: WaitingScheduleItem[] = (deps.ops?.listSchedules(50) ?? [])
    .filter((s) => s.enabled)
    .map((s) => ({
      id: s.id,
      projectId: s.projectId,
      kind: s.kind,
      title: s.title,
      cronOrRunAt: s.cronOrRunAt,
      nextRunAt: s.nextRunAt,
      dispatchMode: s.dispatchMode,
    }));

  const outbox = (deps.alwaysOn?.listAllQueuedOutbox(50) ?? []).map((o) => ({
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
    totalCount: approvals.length + continuations.length + schedules.length + outbox.length,
    approvals,
    continuations,
    schedules,
    outbox,
  };
}

export function formatWaitingQueueMarkdown(q: WaitingQueueSnapshot): string {
  if (q.totalCount === 0) {
    return '当前等待队列为空（无待审批、待续跑、启用中的定时任务或待发外发消息）。';
  }
  const lines: string[] = [`当前等待队列（共 ${q.totalCount} 项）：`];
  if (q.approvals.length > 0) {
    lines.push(`\n**待审批（${q.approvals.length}）**`);
    for (const a of q.approvals) {
      lines.push(`- \`${a.id}\` [${a.actionKind}] ${a.summary}（lock: \`${a.payloadDigest.slice(0, 12)}\`）`);
    }
  }
  if (q.continuations.length > 0) {
    lines.push(`\n**待续跑（${q.continuations.length}）**`);
    for (const c of q.continuations) {
      lines.push(`- \`${c.taskId}\` ${c.title}`);
    }
  }
  if (q.schedules.length > 0) {
    lines.push(`\n**定时 / Follow-up（${q.schedules.length}）**`);
    for (const s of q.schedules) {
      lines.push(`- \`${s.id}\` [${s.kind}] ${s.title}（下次：${s.nextRunAt || s.cronOrRunAt}）`);
    }
  }
  if (q.outbox.length > 0) {
    lines.push(`\n**待发 Outbox（${q.outbox.length}）**`);
    for (const o of q.outbox) {
      lines.push(`- \`${o.id}\` [${o.priority}/${o.targetChannel}] ${o.summaryText.slice(0, 80)}`);
    }
  }
  return lines.join('\n');
}
