import type { Task, TimelineEvent } from '@pegas/contracts';

export type FeedItem =
  | { kind: 'event'; at: string; ev: TimelineEvent }
  | { kind: 'task'; at: string; task: Task };

export interface ConversationFeedModel {
  feed: FeedItem[];
  deliveriesByTask: Map<string, TimelineEvent[]>;
  progressByTask: Map<string, TimelineEvent[]>;
  userVersionsByGroup: Map<string, TimelineEvent[]>;
}

const ACTIVE_OR_PAUSED = new Set<Task['status']>(['running', 'queued', 'waiting_approval', 'waiting_continue']);

export function buildConversationFeed(timeline: TimelineEvent[], tasks: Task[]): ConversationFeedModel {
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

  const items: FeedItem[] = [];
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

    // Consolidate run_failed: show interactive recovery card only when the task is currently failed on this run
    // (or as fallback if there is no delivery and no active/paused state).
    if (ev.kind === 'run_failed') {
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

    if (ev.kind === 'delivery_card' && ev.taskId) {
      const group = delivGroups.get(ev.taskId) ?? [];
      if (group[group.length - 1]?.id !== ev.id) continue;
      if (linked && ACTIVE_OR_PAUSED.has(linked.status)) continue;
    }

    items.push({ kind: 'event', at: ev.createdAt, ev });
  }

  for (const task of tasks) {
    if ((task.status === 'running' || task.status === 'queued') && !startedRuns.has(task.activeRunId ?? '')) {
      items.push({ kind: 'task', at: task.updatedAt || task.createdAt, task });
    }
  }

  return {
    feed: items.sort((a, b) => a.at.localeCompare(b.at)),
    deliveriesByTask: delivGroups,
    progressByTask: progressGroups,
    userVersionsByGroup: userGroups,
  };
}
