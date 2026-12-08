import { PlanReceipt } from './PlanReceipt.js';
import React from 'react';
import { LiveConversationAnchor } from './LiveConversationAnchor.js';
import { AlertTriangle, ArrowRight } from 'lucide-react';
import { WorkerHandbackReceiptSchema, type Task, type TaskLivenessSnapshot, type TimelineEvent } from '@pegas/contracts';
import { MarkdownView } from '../MarkdownView.js';
import { PegasAvatar } from '../PegasAvatar.js';
import { taskHref } from '../../hooks/useTaskLocation.js';
import { LiveRunCard, RunHistoryCard } from './ConversationRunCards.js';
import {
  DeliveryVersionCard,
  PriorDeliveryCollapse,
  StandaloneProgressCard,
  UserMessageBubble,
} from './ConversationMessageCards.js';
import {
  deliveryReceiptText,
  shouldShowSteerReceipt,
  type FeedItem,
  type FeedReplyRef,
} from './conversation-feed.js';
import { RoutingClarificationCard, type RoutingClarificationState } from './RoutingClarificationCard.js';
import { ApprovalRedirectCard, approvalRedirectState } from './ApprovalRedirectCard.js';

const AGENT_SLOT_CLASS = 'w-full max-w-[88%]';

export function PendingConversationMessage({ text, preview, status, error, retryLabel, onRetry }: {
  text: string; preview?: string; status: 'sending' | 'saved' | 'error'; error?: string; retryLabel: string; onRetry: () => void;
}) {
  return (
    <div className="flex flex-col items-end gap-1">
      <div
        className="max-w-[82%] rounded-[20px] rounded-br-[6px] px-4 py-2.5 t-body whitespace-pre-wrap opacity-85"
        style={{ background: 'var(--bg-user)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
      >
        {text}
      </div>
      {preview && (
        <div className={`${AGENT_SLOT_CLASS} self-start whitespace-pre-wrap break-words t-body text-[var(--ink)]`} aria-busy={status === 'sending'}>
          {preview}
        </div>
      )}
      {status === 'sending' && (
        <span role="status" className="t-xs" style={{ color: 'var(--ink-3)' }}>{preview ? '正在回复…' : '正在路由…'}</span>
      )}
      {status === 'error' && (
        <div className="flex items-center gap-2 t-sm" style={{ color: 'var(--danger)' }}>
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden />
          <span>发送失败：{error}</span>
          <button type="button" onClick={onRetry} className="underline">{retryLabel}</button>
        </div>
      )}
    </div>
  );
}

export interface ConversationFeedItemProps {
  item: FeedItem;
  idx: number;
  itemKey: string;
  feed: FeedItem[];
  tasks: Task[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  deliveriesByTask: Map<string, TimelineEvent[]>;
  progressByTask: Map<string, TimelineEvent[]>;
  userVersionsByGroup: Map<string, TimelineEvent[]>;
  replyTo?: FeedReplyRef;
  source?: { key: string; message: TimelineEvent };
  latestKeyByTask: Map<string, string>;
  roundInfoByEventId: Map<string, { index: number; total: number }>;
  visibleDeliveryTaskIds: Set<string>;
  highlighted: boolean;
  routingV3: boolean;
  projectName: (id: string | null) => string | undefined;
  onJumpToKey: (key: string) => void;
  onOpenTask: (task: Task) => void;
  onFocusPending?: (id: string) => void;
  onOpenSession?: (taskId: string) => void;
  onOpenDelivery: (taskId: string, eventId: string) => void;
  onSteerTask: (task: Task) => void;
  onConvertToTask: (text: string) => void;
  onRefresh: () => void;
}

export const ConversationFeedItem: React.FC<ConversationFeedItemProps> = ({
  item,
  idx,
  itemKey,
  feed,
  tasks,
  livenessByTask,
  deliveriesByTask,
  progressByTask,
  userVersionsByGroup,
  replyTo, source,
  latestKeyByTask,
  roundInfoByEventId,
  visibleDeliveryTaskIds,
  highlighted,
  routingV3,
  projectName,
  onJumpToKey,
  onOpenTask,
  onOpenDelivery, onOpenSession, onFocusPending,
  onSteerTask,
  onConvertToTask,
  onRefresh,
}) => {
  const wrapClass = highlighted ? 'rounded-[16px] ring-2 ring-[var(--brand)] p-1 -m-1 tr-fast' : '';

  const compactTask = (task: Task) => <div data-feed-key={itemKey}>
    <LiveConversationAnchor task={task} liveness={livenessByTask[task.id]} onOpenTask={onOpenTask} onSteerTask={onSteerTask} onFocusPending={onFocusPending} />
  </div>;
  const renderLive = (task: Task, started: boolean) => routingV3 ? compactTask(task) : (
    <div data-feed-key={itemKey} className={`${AGENT_SLOT_CLASS} space-y-2 ${wrapClass}`}>
      <LiveRunCard
        task={task}
        started={started}
        routingV3={routingV3}
        projectName={projectName(task.projectId)}
        progressEvents={progressByTask.get(task.id) ?? []}
        replyTo={replyTo}
        onJumpToKey={onJumpToKey}
        onOpenTask={onOpenTask}
        onSteerTask={onSteerTask}
        onRefresh={onRefresh}
      />
      {!routingV3 && !visibleDeliveryTaskIds.has(task.id) && (
        <PriorDeliveryCollapse deliveries={deliveriesByTask.get(task.id) ?? []} />
      )}
    </div>
  );

  if (item.kind === 'task') return renderLive(item.task, false);
  if (item.kind === 'approval') return null;

  const ev = item.ev;
  if (ev.kind === 'clarification_question') return null;
  if (approvalRedirectState(ev)) {
    return <div data-feed-key={itemKey} className={`${AGENT_SLOT_CLASS} ${wrapClass}`}>
      <ApprovalRedirectCard event={ev} task={tasks.find((task) => task.id === ev.taskId)} onRefresh={onRefresh} />
    </div>;
  }
  const isSuperseded = Boolean(ev.taskId && latestKeyByTask.get(ev.taskId) && latestKeyByTask.get(ev.taskId) !== itemKey);

  const clarification = ev.metadata?.routingClarification as RoutingClarificationState | undefined;
  if (ev.kind === 'assistant_reply' && clarification && (clarification.status === 'pending' || clarification.status === 'consumed')) {
    return (
      <div data-feed-key={itemKey} className={`${AGENT_SLOT_CLASS} ${wrapClass}`}>
        <RoutingClarificationCard event={ev} state={clarification} tasks={tasks} projectName={projectName} onOpenTask={onOpenTask} onRefresh={onRefresh} />
      </div>
    );
  }

  if (ev.kind === 'budget_progress') {
    const linked = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : undefined;
    return (
      <div data-feed-key={itemKey} className={`${AGENT_SLOT_CLASS} ${wrapClass}`}>
        <StandaloneProgressCard
          event={ev}
          task={linked}
          projectName={linked ? projectName(linked.projectId) : undefined}
          replyTo={replyTo}
          muted={isSuperseded}
          onJumpToKey={onJumpToKey}
          onOpenTask={onOpenTask}
        />
      </div>
    );
  }

  if ((ev.kind === 'assistant_reply' && ev.metadata.runOutcome === 'stopped')) {
    const task = tasks.find(t => t.id === ev.taskId);
    return <article data-feed-key={itemKey} aria-label="中止回执" className={AGENT_SLOT_CLASS}>
      {source && <button onClick={() => onJumpToKey(source.key)} className="t-xs">↳ 回复「{source.message.content.slice(0, 42)}」</button>}
      <div className="flex items-center gap-2"><PegasAvatar size={20} />{String(ev.metadata.title ?? '事项')} · 已中止</div>
      <p className="t-xs">{ev.content} {task && <button onClick={() => onOpenTask(task)}>查看事项</button>}</p>
    </article>;
  }

  if (ev.kind === 'run_started' || ev.kind === 'run_failed') {
    const task = tasks.find((candidate) => candidate.id === ev.taskId);
    if (routingV3 && task && task.activeRunId === ev.runId) return compactTask(task);
    if (ev.kind === 'run_started' && task?.status === 'running' && task.activeRunId === ev.runId) {
      return renderLive(task, true);
    }
    return (
      <div data-feed-key={itemKey} className={`${AGENT_SLOT_CLASS} ${wrapClass}`}>
        <RunHistoryCard event={ev} task={task} routingV3={routingV3} replyTo={replyTo} onJumpToKey={onJumpToKey} onOpenTask={onOpenTask} onRefresh={onRefresh} />
      </div>
    );
  }

  if (ev.kind === 'task_card') {
    return null;
  }

  if (ev.kind === 'user_message') {
    const groupId = typeof ev.metadata?.editGroupId === 'string' ? ev.metadata.editGroupId : ev.id;
    const linked = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : undefined;
    return (
      <div data-feed-key={itemKey} className={wrapClass}>
        <UserMessageBubble
          versions={userVersionsByGroup.get(groupId) ?? [ev]}
          clean={routingV3}
          linkedTask={linked}
          showSteerReceipt={Boolean(linked && shouldShowSteerReceipt(feed, idx, ev, routingV3))}
          onOpenTask={onOpenTask}
          onRefresh={onRefresh}
        />
      </div>
    );
  }

  if (ev.kind === 'delivery_card') {
    const linked = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : undefined;
    if (routingV3 && ev.taskId) {
      const taskId = ev.taskId;
      const { title, summary, partial } = deliveryReceiptText(ev, linked);
      const currentLocation = typeof window === 'undefined' ? undefined : window.location;
      const href = taskHref(taskId, ev.id, currentLocation?.search, currentLocation?.hash);
      const handleOpen = (event: React.MouseEvent<HTMLAnchorElement>) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpenDelivery(taskId, ev.id);
      };
      const frozen = ev.metadata.replySource as { id?: unknown; at?: unknown; text?: unknown } | undefined;
      const unloadedSource = !source && typeof frozen?.id === 'string' && typeof frozen.text === 'string' && typeof frozen.at === 'string'
        && !feed.some(row => row.kind === 'event' && row.ev.id === frozen.id) ? { text: frozen.text, at: frozen.at } : null;
      return (
        <article data-feed-key={itemKey} aria-label="交付回执" className={`${AGENT_SLOT_CLASS} space-y-1.5 ${wrapClass}`}>
          <div className="flex items-center gap-2">
            {unloadedSource && onOpenSession && <button type="button" className="truncate text-left t-xs" onClick={() => onOpenSession(taskId)}>
              ↳ 回复 {new Date(unloadedSource.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}「{unloadedSource.text}」
            </button>}
            {source && <button type="button" className="truncate text-left t-xs" onClick={() => onJumpToKey(source.key)}>
              ↳ 回复 {new Date(source.message.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}「{source.message.content.slice(0, 42)}」
            </button>}
            <PegasAvatar size={20} />
            <span className="t-xs font-semibold" style={{ color: 'var(--ink)' }}>Pegas</span>
            {Number.isFinite(Date.parse(ev.createdAt)) && (
              <span className="t-xs t-num" style={{ color: 'var(--ink-3)' }}>
                {new Date(ev.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
              </span>
            )}
          </div>
          <a
            href={href}
            className="group block rounded-[14px] border px-3.5 py-2.5 space-y-1 tr-fast hover-soft"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            onClick={handleOpen}
          >
            <div className="flex items-center justify-between gap-2 min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <span className="t-sm font-semibold truncate text-[var(--ink)]">{title}</span>
                <span className="shrink-0 t-xs text-[var(--ok)]">{partial ? '部分结果' : '已完成'}</span>

              </div>
              <span className="inline-flex shrink-0 items-center gap-1 t-xs font-medium text-[var(--brand)] group-hover:underline">
                查看结果 <ArrowRight size={12} strokeWidth={1.7} aria-hidden />
              </span>
            </div>
            <p className="t-xs line-clamp-2 break-words text-[var(--ink-2)] m-0">{summary}</p>
          </a>
          {ev.runId && typeof ev.metadata.planDigest === 'string' && <PlanReceipt task={taskId} run={ev.runId} digest={ev.metadata.planDigest}
            markdown={ev.content} current={linked?.activeRunId === ev.runId && linked.status === 'completed' && !linked.mergedAt} onRefresh={onRefresh} />}
        </article>
      );
    }
    const group = ev.taskId ? (deliveriesByTask.get(ev.taskId) ?? [ev]) : [ev];
    return (
      <div data-feed-key={itemKey} className={`${AGENT_SLOT_CLASS} ${wrapClass}`}>
        <DeliveryVersionCard
          deliveries={group}
          pinnedEvent={ev}
          roundInfo={roundInfoByEventId.get(ev.id)}
          progressEvents={ev.taskId ? (progressByTask.get(ev.taskId) ?? []) : []}
          task={linked}
          projectName={linked ? projectName(linked.projectId) : undefined}
          replyTo={replyTo}
          muted={isSuperseded}
          onJumpToKey={onJumpToKey}
          onOpenTask={onOpenTask}
          onRefresh={onRefresh}
        />
      </div>
    );
  }

  const meta = (ev.metadata ?? {}) as { sourceUserText?: string };
  const handback = WorkerHandbackReceiptSchema.safeParse(ev.metadata?.workerHandback).data;
  const sourceTask = handback && tasks.find((task) => task.id === handback.taskId);
  const location = typeof window === 'undefined' ? undefined : window.location;
  return (
    <div data-feed-key={itemKey} className={`group ${AGENT_SLOT_CLASS} space-y-2 ${wrapClass}`}>
      {handback && <p className="t-sm break-words">
        <a
          href={taskHref(handback.taskId, undefined, location?.search, location?.hash)}
          className="font-medium underline underline-offset-2"
          onClick={(event) => {
            if (!sourceTask || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onOpenTask(sourceTask);
          }}
        >
          查看来源事项「{handback.title || '原事项'}」
        </a>
        {handback.preview && <> · {handback.preview}</>}
      </p>}
      <div className="flex items-center gap-2">
        <PegasAvatar size={20} />
        <span className="t-xs font-semibold" style={{ color: 'var(--ink)' }}>Pegas</span>
        {ev.sourceChannel && ev.sourceChannel !== 'web' && (
          <span className="text-[10px] px-1.5 py-0.2 rounded-full studio-well" style={{ color: 'var(--ink-3)' }}>
            {ev.sourceChannel === 'telegram' ? '✈ Telegram' : ev.sourceChannel}
          </span>
        )}
        {Number.isFinite(Date.parse(ev.createdAt)) && (
          <span className="t-xs t-num" style={{ color: 'var(--ink-3)' }}>
            {new Date(ev.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
          </span>
        )}
      </div>
      <div className="t-body" style={{ color: 'var(--ink)' }}>
        <MarkdownView text={ev.content} />
      </div>
      {!handback && !ev.taskId && meta.sourceUserText && (
        <button
          type="button"
          onClick={() => onConvertToTask(meta.sourceUserText!)}
          className="inline-flex items-center gap-1 t-sm hover:underline opacity-0 group-hover:opacity-100 focus-visible:opacity-100 tr-fast"
          style={{ color: 'var(--ink-3)' }}
        >
          <span>误判？转为后台任务执行</span>
          <ArrowRight size={13} strokeWidth={1.6} />
        </button>
      )}
    </div>
  );
};
