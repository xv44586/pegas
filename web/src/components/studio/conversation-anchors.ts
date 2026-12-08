import type { Task, TimelineEvent } from '@pegas/contracts';
import { getFeedItemKey, type FeedItem } from './conversation-feed.js';

export interface ConversationAnchor {
  task?: Task;
  result?: TimelineEvent;
}

export function indexConversationAnchors(feed: FeedItem[], tasks: Task[]) {
  const origins = new Map<string, { key: string; message: TimelineEvent; sequence: number }>();
  const anchors = new Map<string, ConversationAnchor>();
  const sources = new Map<string, { key: string; message: TimelineEvent }>();
  const hidden = new Set<string>();
  const current = new Map(tasks.filter(t => t.activeRunId).map(t => [JSON.stringify([t.id, t.activeRunId]), t]));
  const activeTurns = new Map(tasks.filter(t => t.activeTurnId).map(t => [JSON.stringify([t.id, t.activeTurnId]), t]));
  let sequence = 0;
  let lastTask: string | null = null;
  for (const item of feed) {
    const key = getFeedItemKey(item);
    const owner = item.kind === 'event' ? item.ev.taskId : item.kind === 'task' ? item.task.id : item.approval.taskId;
    if (owner !== lastTask) sequence++;
    lastTask = owner;
    if (item.kind === 'task') {
      if (origins.has(JSON.stringify([item.task.id, item.task.activeRunId])) || (item.task.activeTurnId && origins.has(JSON.stringify([item.task.id, item.task.activeTurnId])))) hidden.add(key);
      continue;
    }
    if (item.kind !== 'event') continue;
    const ev = item.ev;
    if (ev.kind === 'user_message' || (ev.kind === 'assistant_reply' && !ev.runId)) sequence++;
    const run = ev.metadata.approvalRedirectRunId || ev.runId || ev.turnId;
    if (!ev.taskId || typeof run !== 'string') continue;
    const runKey = JSON.stringify([ev.taskId, run]);
    if (ev.kind === 'user_message' && !origins.has(runKey) && !ev.metadata.followUpMode
        && (!ev.metadata.approvalRedirectForRunId || ev.metadata.approvalRedirectRunId)) {
      const turnKey = ev.turnId && JSON.stringify([ev.taskId, ev.turnId]);
      const entry = { key, message: ev, sequence };
      origins.set(runKey, entry);
      if (turnKey && !origins.has(turnKey)) origins.set(turnKey, entry);
      const task = current.get(runKey) ?? (turnKey && activeTurns.get(turnKey));
      if (task) anchors.set(key, { task });
      continue;
    }
    const frozen = ev.metadata.replySource as { id?: string } | undefined;
    const origin = origins.get(runKey) ?? (ev.turnId && origins.get(JSON.stringify([ev.taskId, ev.turnId])));
    if (frozen?.id && origin && frozen.id !== origin.message.id) continue;
    if (!origin) continue;
    if ((ev.kind === 'run_started' || ev.kind === 'run_failed') && current.has(runKey)) hidden.add(key);
    if (ev.kind === 'delivery_card' || (ev.kind === 'assistant_reply' && ev.metadata.runOutcome === 'stopped')) {
      if (sequence > origin.sequence) {
        anchors.set(origin.key, { result: ev });
        sources.set(key, origin);
      } else {
        anchors.delete(origin.key);
      }
    }
  }
  return { anchors, sources, hidden };
}
