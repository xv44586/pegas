import { ReminderApprovalPrefix, type OutboxMessageKind, type OutboxMessageRecord, type Task, type TaskLivenessSnapshot } from '@pegas/contracts';
import type { PendingApprovalItem } from '../../api/client.js';

export type InboxTab = 'action' | 'unread' | 'briefing' | 'archive';
export type InboxKindFilter = 'all' | 'alert' | 'delivery' | 'approval' | 'briefing';

export const INBOX_KIND_FILTERS: Array<{ id: InboxKindFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'alert', label: '告警与巡检' },
  { id: 'delivery', label: '任务交付' },
  { id: 'approval', label: '审批与澄清' },
  { id: 'briefing', label: '每日简报' },
];

export function formatInboxTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export type InboxActionEntry =
  | {
      id: string;
      kind: 'approval';
      title: string;
      subtitle: string;
      at: string;
      urgent: boolean;
      task?: Task;
      approval: PendingApprovalItem;
    }
  | {
      id: string;
      kind: 'stalled';
      title: string;
      subtitle: string;
      at: string;
      urgent: boolean;
      task: Task;
      liveness: TaskLivenessSnapshot;
    }
  | {
      id: string;
      kind: 'failed';
      title: string;
      subtitle: string;
      at: string;
      urgent: boolean;
      task: Task;
    }
  | {
      id: string;
      kind: 'clarifying';
      title: string;
      subtitle: string;
      at: string;
      urgent: boolean;
      task: Task;
    };

export interface InboxOutboxThread {
  id: string;
  taskId: string | null;
  task?: Task;
  title: string;
  latest: OutboxMessageRecord;
  messages: OutboxMessageRecord[];
  messageIds: string[];
  unreadIds: string[];
  hasUnread: boolean;
  isArchived: boolean;
  category: Exclude<InboxKindFilter, 'all'>;
  alertCount: number;
  at: string;
}

export interface InboxModel {
  actionItems: InboxActionEntry[];
  unreadThreads: InboxOutboxThread[];
  archiveThreads: InboxOutboxThread[];
  actionCount: number;
  unreadCount: number;
  badgeCount: number;
}

export function classifyOutboxKind(kind: OutboxMessageKind): Exclude<InboxKindFilter, 'all'> {
  if (kind === 'system_alert' || kind === 'followup_nudge') return 'alert';
  if (kind === 'delivery_card' || kind === 'assistant_reply') return 'delivery';
  if (kind === 'approval_request' || kind === 'clarification_question') return 'approval';
  return 'briefing';
}

export function outboxKindLabel(kind: OutboxMessageKind): string {
  switch (kind) {
    case 'system_alert':
      return 'Watchdog 告警';
    case 'delivery_card':
      return '任务交付';
    case 'approval_request':
      return '审批请求';
    case 'clarification_question':
      return '需要澄清';
    case 'followup_nudge':
      return '提醒';
    case 'briefing_digest':
      return '每日简报';
    case 'assistant_reply':
    default:
      return '系统回复';
  }
}

export function isReminderNotification(message: OutboxMessageRecord): boolean {
  return message.kind === 'followup_nudge' && message.dedupeKey?.startsWith(`timer:${ReminderApprovalPrefix}`) === true;
}

export function buildInboxModel(input: {
  approvals: PendingApprovalItem[];
  tasks: Task[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  outboxItems: OutboxMessageRecord[];
}): InboxModel {
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const approvalTaskIds = new Set(input.approvals.map((a) => a.taskId));

  const actionItems: InboxActionEntry[] = [];
  for (const a of input.approvals) {
    const linked = taskById.get(a.taskId);
    const isBudget = a.actionKind === 'budget_override' && a.id.startsWith('budget:');
    actionItems.push({
      id: `action:approval:${a.id}`,
      kind: 'approval',
      title: linked?.title ?? (isBudget ? '工具步数已达上限' : a.actionKind),
      subtitle: a.decisionContext?.decision || a.summary,
      at: a.createdAt ?? linked?.updatedAt ?? '',
      urgent: true,
      task: linked,
      approval: a,
    });
  }

  for (const t of input.tasks) {
    if (approvalTaskIds.has(t.id)) continue;
    if (t.status === 'failed') {
      actionItems.push({
        id: `action:failed:${t.id}`,
        kind: 'failed',
        title: t.title,
        subtitle: t.clarifiedGoal || t.intent || '任务执行失败，需检查错误并决定是否重试',
        at: t.updatedAt,
        urgent: true,
        task: t,
      });
      continue;
    }
    if (t.status === 'clarifying') {
      actionItems.push({
        id: `action:clarifying:${t.id}`,
        kind: 'clarifying',
        title: t.title,
        subtitle: t.clarifiedGoal || t.intent || '需要你补充说明后继续执行',
        at: t.updatedAt,
        urgent: true,
        task: t,
      });
      continue;
    }
    if (t.status !== 'running' && t.status !== 'queued') continue;
    const snap = input.livenessByTask[t.id];
    if (!snap || snap.health !== 'stalled') continue;
    actionItems.push({
      id: `action:stalled:${t.id}`,
      kind: 'stalled',
      title: t.title,
      subtitle: snap.watchdogNote || `在「${snap.currentPhase}」已静默 ${snap.lastActivityAgoSec}s`,
      at: snap.lastCheckedAt,
      urgent: true,
      task: t,
      liveness: snap,
    });
  }

  actionItems.sort((a, b) => b.at.localeCompare(a.at));

  // Group outbox items by taskId while keeping per-delivery readAt state intact so Turn N+1
  // always surfaces as unread even if Turn N was previously marked read or archived.
  const grouped = new Map<string, OutboxMessageRecord[]>();
  const sortedOutbox = [...input.outboxItems].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const msg of sortedOutbox) {
    const key = msg.taskId && !isReminderNotification(msg) ? `task:${msg.taskId}` : `msg:${msg.id}`;
    const list = grouped.get(key) ?? [];
    list.push(msg);
    grouped.set(key, list);
  }

  const unreadThreads: InboxOutboxThread[] = [];
  const archiveThreads: InboxOutboxThread[] = [];

  for (const [key, messages] of grouped.entries()) {
    const latest = messages[0]!;
    const task = latest.taskId ? taskById.get(latest.taskId) : undefined;
    const unreadIds = messages.filter((m) => !m.readAt && !m.archivedAt).map((m) => m.id);
    const allArchived = messages.every((m) => Boolean(m.archivedAt));
    const alertCount = messages.filter((m) => m.kind === 'system_alert').length;
    const title = task?.title || latest.payload.title || outboxKindLabel(latest.kind);

    const thread: InboxOutboxThread = {
      id: `thread:${key}`,
      taskId: latest.taskId,
      task,
      title,
      latest,
      messages,
      messageIds: messages.map((m) => m.id),
      unreadIds,
      hasUnread: unreadIds.length > 0,
      isArchived: allArchived,
      category: classifyOutboxKind(latest.kind),
      alertCount,
      at: latest.createdAt,
    };

    if (thread.hasUnread && !thread.isArchived) {
      unreadThreads.push(thread);
    } else {
      archiveThreads.push(thread);
    }
  }

  unreadThreads.sort((a, b) => b.at.localeCompare(a.at));
  archiveThreads.sort((a, b) => b.at.localeCompare(a.at));

  const actionCount = actionItems.length;
  const unreadCount = unreadThreads.length;

  return {
    actionItems,
    unreadThreads,
    archiveThreads,
    actionCount,
    unreadCount,
    badgeCount: actionCount + unreadCount,
  };
}

export function filterInboxThreads(
  threads: InboxOutboxThread[],
  filter: InboxKindFilter,
  query: string,
): InboxOutboxThread[] {
  const q = query.trim().toLowerCase();
  return threads.filter((t) => {
    if (filter === 'alert' && t.category !== 'alert' && t.alertCount === 0) return false;
    if (filter !== 'all' && filter !== 'alert' && t.category !== filter) return false;
    if (!q) return true;
    return (
      t.title.toLowerCase().includes(q) ||
      t.latest.summaryText.toLowerCase().includes(q) ||
      t.messages.some((m) => m.summaryText.toLowerCase().includes(q))
    );
  });
}

export function inboxPreview(message: OutboxMessageRecord): string {
  const text = message.payload.markdown?.trim() || message.summaryText;
  const preview = text
    .replace(/^```[^\r\n]*$/gm, '')
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, '')
    .replace(/\[([^\]\n]+)\]\([^\n)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim() || message.summaryText;
  const limit = 180;
  return preview.length > limit ? preview.slice(0, limit).trimEnd() + '…' : preview;
}
