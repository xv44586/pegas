import type { Task, TimelineEvent } from '@pegas/contracts';
import type { PendingApprovalItem } from '../../api/client.js';
import { describeWatchdogNotice } from './watchdog-notice.js';

export type FeedItem =
  | { kind: 'event'; at: string; ev: TimelineEvent; alertKey?: string }
  | { kind: 'task'; at: string; task: Task }
  | { kind: 'approval'; at: string; approval: PendingApprovalItem };

export interface FeedReplyRef {
  targetKey: string;
  targetKind: 'user' | 'task_update';
  label: string;
  preview: string;
  taskTitle?: string;
}

export interface ConversationFeedModel {
  feed: FeedItem[];
  deliveriesByTask: Map<string, TimelineEvent[]>;
  progressByTask: Map<string, TimelineEvent[]>;
  userVersionsByGroup: Map<string, TimelineEvent[]>;
  replyToByKey: Map<string, FeedReplyRef>;
  latestKeyByTask: Map<string, string>;
  roundInfoByEventId: Map<string, { index: number; total: number }>;
  visibleDeliveryTaskIds: Set<string>;
}

const ACTIVE_OR_PAUSED = new Set<Task['status']>(['running', 'queued', 'waiting_approval', 'waiting_continue']);

export function cleanTaskTitle(title: string): string {
  const trimmed = title.trim();
  const stripped = trimmed.replace(/(?:\s*·\s*续)+$/g, '').trim();
  if (!stripped) return trimmed;
  return stripped !== trimmed ? `${stripped} · 续` : stripped;
}

export function getFeedItemKey(item: FeedItem): string {
  if (item.kind === 'task') return `task:${item.task.id}`;
  if (item.kind === 'approval') return `approval:${item.approval.id}`;
  if (item.alertKey) return item.alertKey;
  const ev = item.ev;
  if (ev.kind === 'user_message') {
    const groupId = typeof ev.metadata?.editGroupId === 'string' ? ev.metadata.editGroupId : ev.id;
    return `user:${groupId}`;
  }
  return `ev:${ev.id}`;
}

export function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:^\1[ \t]*(?=\r?$)|(?![\s\S]))/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/(^|[\s(（【「『])(\*|_)(?=\S)([^*\n_]*?\S)\2(?=[\s.,!?;:)\u3002\uff0c\uff01\uff1f\uff1b\uff1a）】」』]|$)/g, '$1$3')
    .replace(/^[ \t]*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function makePreview(raw: string, maxLen = 44): string {
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen)}…`;
}

export function deliveryReceiptText(event: TimelineEvent, task?: Task) {
  const title = task?.title ?? (typeof event.metadata?.title === 'string' ? event.metadata.title : '');
  const prose = event.content.slice(0, 1600)
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:^\1[ \t]*(?=\r?$)|(?![\s\S]))/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  const paragraph = prose.split(/\r?\n\s*\r?\n/).find((block) => {
    const text = block.trim();
    return text && !text.startsWith('```') && !/^#{1,6} [^\n]+$/.test(text);
  });
  return {
    title: cleanTaskTitle(title) || '事项交付',
    summary: makePreview(stripInlineMarkdown(paragraph ?? ''), 96) || '完整结果已保存在事项中。',
    partial: event.metadata?.partial === true,
  };
}

export function shouldShowSteerReceipt(feed: FeedItem[], idx: number, ev: TimelineEvent, routingV3 = false): boolean {
  if (!ev.taskId || ev.metadata?.routedTo !== 'continue_task') return false;
  if (routingV3 && ev.metadata.followUpMode) return true;
  const next = feed[idx + 1];
  if (!next) return true;
  if (next.kind === 'task') return next.task.id !== ev.taskId;
  if (next.kind === 'approval') return next.approval.taskId !== ev.taskId;
  return next.ev.taskId !== ev.taskId || next.ev.kind === 'user_message';
}

function getItemTaskId(item: FeedItem): string | null {
  if (item.kind === 'approval') return item.approval.taskId;
  return item.kind === 'task' ? item.task.id : (item.ev.taskId ?? null);
}

function placeChatRepliesAfterOrigin(items: FeedItem[]): FeedItem[] {
  const origins = new Map<string, number>();
  items.forEach((item, index) => {
    if (item.kind === 'event' && item.ev.kind === 'user_message' && !item.ev.taskId && !item.ev.runId) {
      origins.set(item.ev.id, index);
    }
  });
  const deferred = new Map<string, FeedItem[]>();
  return items.flatMap((item, index) => {
    if (item.kind !== 'event' || item.ev.taskId || item.ev.runId) return item;
    const event = item.ev;
    if (event.kind === 'user_message') {
      const replies = deferred.get(event.id);
      return replies ? [item, ...replies] : item;
    }
    const originId = event.metadata.replyToEventId;
    if (event.kind !== 'assistant_reply' || !originId) return item;
    const originIndex = origins.get(originId);
    // Move only an inverted pair sharing a timestamp. Unloaded origins have no position to defer to.
    if (originIndex === undefined || originIndex <= index || items[originIndex]?.at !== item.at) return item;
    const replies = deferred.get(originId) ?? [];
    replies.push(item);
    deferred.set(originId, replies);
    return [];
  });
}

export function buildConversationFeed(
  timeline: TimelineEvent[], tasks: Task[], routingV3 = false, approvals: PendingApprovalItem[] = [],
): ConversationFeedModel {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const delivGroups = new Map<string, TimelineEvent[]>();
  const progressGroups = new Map<string, TimelineEvent[]>();
  const userGroups = new Map<string, TimelineEvent[]>();
  const latestUserByGroup = new Map<string, string>();
  const latestFailedByTask = new Map<string, string>();
  const startedRuns = new Set<string>();

  for (const ev of timeline) {
    if (ev.kind === 'run_started' && ev.runId) startedRuns.add(ev.runId);
    if (ev.kind === 'run_failed' && ev.taskId) latestFailedByTask.set(ev.taskId, ev.id);
    if (ev.kind === 'delivery_card' && ev.taskId) {
      const list = delivGroups.get(ev.taskId) ?? [];
      list.push(ev);
      delivGroups.set(ev.taskId, list);
    }
    if (ev.kind === 'budget_progress' && ev.taskId) {
      const list = progressGroups.get(ev.taskId) ?? [];
      list.push(ev);
      progressGroups.set(ev.taskId, list);
    }
    if (ev.kind === 'user_message') {
      const groupId = typeof ev.metadata?.editGroupId === 'string' ? ev.metadata.editGroupId : ev.id;
      const list = userGroups.get(groupId) ?? [];
      list.push(ev);
      userGroups.set(groupId, list);
      latestUserByGroup.set(groupId, ev.id);
    }
  }

  const roundInfoByEventId = new Map<string, { index: number; total: number }>();
  for (const [, list] of delivGroups.entries()) {
    list.forEach((ev, idx) => {
      roundInfoByEventId.set(ev.id, { index: idx + 1, total: list.length });
    });
  }

  // Track user messages per task by timestamp so we keep prior deliveries that were followed by a new user turn.
  const userTimesByTask = new Map<string, string[]>();
  for (const ev of timeline) {
    if (ev.kind === 'user_message' && ev.taskId) {
      const list = userTimesByTask.get(ev.taskId) ?? [];
      list.push(ev.createdAt);
      userTimesByTask.set(ev.taskId, list);
    }
  }

  const hasUserMessageBetween = (taskId: string, afterIso: string, beforeIso?: string): boolean => {
    const times = userTimesByTask.get(taskId);
    if (!times || times.length === 0) return false;
    return times.some((t) => t > afterIso && (!beforeIso || t < beforeIso));
  };

  const items: FeedItem[] = [];
  const alerts = new Map<string, number>();
  const warnedRuns = new Set(routingV3 ? timeline.flatMap((event) =>
    event.runId && event.kind === 'task_card' && describeWatchdogNotice(event).isStalledNotice ? [event.runId] : [],
  ) : []);
  for (const ev of timeline) {
    if (ev.kind === 'user_message') {
      const groupId = typeof ev.metadata?.editGroupId === 'string' ? ev.metadata.editGroupId : ev.id;
      if (latestUserByGroup.get(groupId) !== ev.id) continue;
    }
    if (ev.kind === 'assistant_reply' && ev.metadata?.supersededByEventId) continue;

    const linked = ev.taskId ? taskById.get(ev.taskId) : undefined;
    const hasDelivery = Boolean(ev.taskId && (delivGroups.get(ev.taskId)?.length ?? 0) > 0);

    // Consolidate run_started: only keep the live active run card; historical starts belong in TaskArchiveModal.
    if (ev.kind === 'run_started') {
      const isLiveActive = Boolean(linked && linked.status === 'running' && linked.activeRunId === ev.runId);
      if (!isLiveActive) continue;
    }

    // Consolidate run_failed: show interactive recovery card only when the task is currently failed on this run.
    if (ev.kind === 'run_failed' && !(ev.runId && warnedRuns.has(ev.runId))) {
      if (linked) {
        const isCurrentFailure = linked.status === 'failed' && linked.activeRunId === ev.runId;
        if (!isCurrentFailure) continue;
      } else if (ev.taskId && latestFailedByTask.get(ev.taskId) !== ev.id) {
        continue;
      }
    }

    // Consolidate budget_progress: attach inside LiveRunCard / DeliveryVersionCard instead of floating as orphan cards.
    if (ev.kind === 'budget_progress' && ev.taskId) {
      const hostedByTaskCard = Boolean(
        hasDelivery
        || (linked && (ACTIVE_OR_PAUSED.has(linked.status) || linked.status === 'failed')),
      );
      if (hostedByTaskCard) continue;
      const group = progressGroups.get(ev.taskId) ?? [];
      if (group[group.length - 1]?.id !== ev.id) continue;
    }

    if (!routingV3 && ev.kind === 'delivery_card' && ev.taskId) {
      const group = delivGroups.get(ev.taskId) ?? [];
      const pos = group.findIndex((d) => d.id === ev.id);
      const nextDeliv = pos >= 0 ? group[pos + 1] : undefined;
      if (nextDeliv) {
        // Keep prior round in place if a user follow-up occurred between this delivery and the next round;
        // otherwise collapse button-only retries into the latest delivery card.
        if (!hasUserMessageBetween(ev.taskId, ev.createdAt, nextDeliv.createdAt)) continue;
      } else if (linked && ACTIVE_OR_PAUSED.has(linked.status)) {
        // Task is currently running a new round: keep this completed round visible in place if a user follow-up triggered it.
        if (!hasUserMessageBetween(ev.taskId, ev.createdAt)) continue;
      }
    }

    if (routingV3 && ev.kind === 'auto_guard_circuit' && approvals.some((a) => a.id === ev.metadata?.approvalId)) continue;
    const isAlert = routingV3 && ev.runId && (ev.kind === 'run_failed'
      || (ev.kind === 'task_card' && describeWatchdogNotice(ev).isStalledNotice));
    if (isAlert) {
      const alertKey = `run-alert:${ev.runId}`;
      const first = alerts.get(alertKey);
      if (first !== undefined) {
        const prior = items[first]!;
        if (prior.kind === 'event' && (ev.kind === 'run_failed' || prior.ev.kind !== 'run_failed')) {
          items[first] = { kind: 'event', at: prior.at, ev, alertKey };
        }
        continue;
      }
      alerts.set(alertKey, items.length);
      items.push({ kind: 'event', at: ev.createdAt, ev, alertKey });
    } else {
      items.push({ kind: 'event', at: ev.createdAt, ev });
    }
  }

  if (routingV3) {
    for (const approval of approvals) {
      const task = taskById.get(approval.taskId);
      const expectedStatus = approval.actionKind === 'budget_override' ? 'waiting_continue' : 'waiting_approval';
      if (task && (task.status !== expectedStatus || task.activeRunId !== approval.runId)) continue;
      items.push({ kind: 'approval', at: approval.createdAt ?? task?.updatedAt ?? '', approval });
    }
  }

  for (const task of tasks) {
    if ((task.status === 'running' || task.status === 'queued') && !startedRuns.has(task.activeRunId ?? '')) {
      items.push({ kind: 'task', at: task.updatedAt || task.createdAt, task });
    }
  }

  const sorted = placeChatRepliesAfterOrigin(items.sort((a, b) => a.at.localeCompare(b.at)));

  // Build causal reply-to references and single-active-state tracking per task.
  const replyToByKey = new Map<string, FeedReplyRef>();
  const latestKeyByTask = new Map<string, string>();
  const lastUserByTask = new Map<string, { index: number; key: string; preview: string }>();
  const lastUpdateByTask = new Map<string, { index: number; key: string; preview: string }>();

  for (let i = 0; i < sorted.length; i += 1) {
    const item = sorted[i]!;
    const key = getFeedItemKey(item);
    const taskId = getItemTaskId(item);
    if (!taskId) continue;

    if (item.kind === 'event' && item.ev.kind === 'user_message') {
      if (!item.ev.metadata.approvalRedirectForRunId || item.ev.metadata.approvalRedirectRunId) {
        lastUserByTask.set(taskId, { index: i, key, preview: makePreview(item.ev.content) });
      }
      continue;
    }
    if (item.kind === 'event' && item.ev.metadata.approvalRedirect) continue;

    latestKeyByTask.set(taskId, key);
    const linked = taskById.get(taskId);
    const taskTitle = linked ? cleanTaskTitle(linked.title) : undefined;
    const prevUser = lastUserByTask.get(taskId);
    const prevUpdate = lastUpdateByTask.get(taskId);

    // Prefer chaining from a previous agent milestone on the same task if it occurred after the last user message.
    if (prevUpdate && (!prevUser || prevUpdate.index > prevUser.index)) {
      replyToByKey.set(key, {
        targetKey: prevUpdate.key,
        targetKind: 'task_update',
        label: '接续',
        preview: prevUpdate.preview,
        taskTitle,
      });
    } else if (prevUser && i - prevUser.index > 1) {
      // Intervening message/task exists between user prompt and this card -> show explicit reply-to quote.
      replyToByKey.set(key, {
        targetKey: prevUser.key,
        targetKind: 'user',
        label: '回复你',
        preview: prevUser.preview,
        taskTitle,
      });
    }

    const updatePreview = item.kind === 'task' ? cleanTaskTitle(item.task.title)
      : makePreview((item.kind === 'approval' ? item.approval.summary : item.ev.content) || taskTitle || '任务更新');
    lastUpdateByTask.set(taskId, { index: i, key, preview: updatePreview });
  }

  const visibleDeliveryTaskIds = new Set<string>();
  for (const item of sorted) {
    if (item.kind === 'event' && item.ev.kind === 'delivery_card' && item.ev.taskId) {
      visibleDeliveryTaskIds.add(item.ev.taskId);
    }
  }

  return {
    feed: sorted,
    deliveriesByTask: delivGroups,
    progressByTask: progressGroups,
    userVersionsByGroup: userGroups,
    replyToByKey,
    latestKeyByTask,
    roundInfoByEventId,
    visibleDeliveryTaskIds,
  };
}
