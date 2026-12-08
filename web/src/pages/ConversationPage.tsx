import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Eraser, Sparkles } from 'lucide-react';
import { useConversationClear } from '../components/studio/use-conversation-clear.js';
import type { OutboxMessageRecord, Project, Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';
import {
  type ApprovalPolicy,
  type PendingApprovalItem,
} from '../api/client.js';
import { ComposerBar } from '../components/ComposerBar.js';
import { PegasAvatar } from '../components/PegasAvatar.js';
import { DailyBriefingCard } from '../components/studio/DailyBriefingCard.js';
import { OutboxRemindersCard } from '../components/studio/OutboxRemindersCard.js';
import { ConversationFeedItem, PendingConversationMessage } from '../components/studio/ConversationFeedItem.js';
import { LiveActionTray } from '../components/studio/LiveActionTray.js';
import { buildConversationFeed, getFeedItemKey } from '../components/studio/conversation-feed.js';
import { describeWatchdogNotice } from '../components/studio/watchdog-notice.js';
import { useConversationSend } from '../components/studio/use-conversation-send.js';

export interface ConversationPageProps {
  timeline: TimelineEvent[];
  hasMoreTimeline?: boolean;
  loadingOlderTimeline?: boolean;
  onLoadOlderTimeline?: () => void;
  tasks: Task[];
  projects: Project[];
  approvals: PendingApprovalItem[];
  outboxItems?: OutboxMessageRecord[];
  onRefreshInbox?: () => void;
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  llmConfigured: boolean;
  routingV3?: boolean;
  approvalPolicy: ApprovalPolicy;
  onOpenTask: (task: Task) => void;
  onOpenDelivery: (taskId: string, eventId: string) => void;
  onOpenPreferences: () => void;
  onQuickSetting: (patch: { approvalPolicy: ApprovalPolicy }) => Promise<void>;
  onRefresh: () => void;
}

function formatDayLabel(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const dayKey = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  if (dayKey(d) === dayKey(now)) return '今天';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(d) === dayKey(yesterday)) return '昨天';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export const ConversationPage: React.FC<ConversationPageProps> = ({
  timeline,
  hasMoreTimeline = false,
  loadingOlderTimeline = false,
  onLoadOlderTimeline,
  tasks,
  projects,
  approvals,
  outboxItems = [],
  onRefreshInbox,
  livenessByTask,
  llmConfigured,
  routingV3 = false,
  approvalPolicy,
  onOpenTask,
  onOpenDelivery,
  onOpenPreferences,
  onQuickSetting,
  onRefresh,
}) => {
  const [composerFocused, setComposerFocused] = useState(false);
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const screen = useConversationClear(scrollRef);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const followsReply = useRef(true);
  const {
    draft, setDraft, composerNotice, targetTask, steerMode, selectTargetTask,
    visibleOptimistic, sendingAny, submitDraft, retryMessage, convertToTask, updateMode, clearTarget,
  } = useConversationSend(tasks, timeline, routingV3, onRefresh, () => { followsReply.current = true; });
  const projectName = (id: string | null) => projects.find((p) => p.id === id)?.name ?? undefined;
  const filteredTimeline = useMemo(() => {
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    return timeline.filter((ev) => {
      if (ev.kind !== 'task_card') return true;
      const linked = ev.taskId ? taskById.get(ev.taskId) : undefined;
      const snap = ev.taskId ? livenessByTask[ev.taskId] : undefined;
      return describeWatchdogNotice(ev, linked, snap).isStalledNotice;
    });
  }, [timeline, tasks, livenessByTask]);

  const feedModel = useMemo(() => buildConversationFeed(filteredTimeline, tasks, routingV3, approvals),
    [filteredTimeline, tasks, routingV3, approvals]);
  const shownPending = visibleOptimistic.filter((m) => !screen.isHidden(m.id));
  const shownFeed = feedModel.feed.filter((item) => !screen.isHidden(getFeedItemKey(item)));
  const previewLength = visibleOptimistic.reduce((length, message) => length + (message.preview?.length ?? 0), 0);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller && previewLength > 0 && followsReply.current) scroller.scrollTop = scroller.scrollHeight;
  }, [previewLength]);

  useEffect(() => {
    if (followsReply.current) bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [visibleOptimistic.length]);

  const jumpToKey = (targetKey: string) => {
    const container = scrollRef.current;
    if (!container) return;
    const revealTarget = () => container.querySelector<HTMLElement>(`[data-feed-key="${CSS.escape(targetKey)}"]`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (screen.isHidden(targetKey)) {
      screen.restore();
      requestAnimationFrame(revealTarget);
    } else revealTarget();
    setHighlightedKey(targetKey);
    window.setTimeout(() => {
      setHighlightedKey((prev) => (prev === targetKey ? null : prev));
    }, 1400);
  };

  let prevDay = '';

  return (
    <div className="flex h-full overflow-hidden relative">
      <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
        <div className="shrink-0 flex justify-end px-4 sm:px-6 pt-2">
          <button type="button" disabled={sendingAny}
            title={sendingAny ? '发送完成后可清屏' : '收起当前内容，保留历史对话'}
            className="btn-sec px-3 py-1.5 t-xs flex items-center gap-1.5 disabled:opacity-50"
            onClick={() => {
              screen.clear([...feedModel.feed.map(getFeedItemKey), ...visibleOptimistic.map((m) => m.id)]);
              clearTarget();
              setHighlightedKey(null);
              followsReply.current = true;
            }}>
            <Eraser size={14} aria-hidden="true" />清屏
          </button>
        </div>
        <div ref={scrollRef} tabIndex={0} role="region" aria-label="对话记录" {...screen.historyGestures}
          className="flex-1 overflow-y-auto clean-scroll px-4 sm:px-6 py-5" onScroll={(event) => {
          const element = event.currentTarget;
          followsReply.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
        }}>
          <div className="max-w-[740px] mx-auto space-y-5">
            {screen.cleared && (
              <div className="flex justify-center">
                <button type="button" className="px-3.5 py-1.5 rounded-full btn-sec t-xs"
                  onClick={screen.restore}>查看更早对话（也可向上滚动）</button>
              </div>
            )}
            {!screen.cleared && hasMoreTimeline && onLoadOlderTimeline && (
              <div className="flex justify-center">
                <button
                  type="button"
                  disabled={loadingOlderTimeline}
                  onClick={onLoadOlderTimeline}
                  className="px-3.5 py-1.5 rounded-full btn-sec t-xs font-medium disabled:opacity-50"
                >
                  {loadingOlderTimeline ? '正在加载更早记录…' : '加载更早对话记录'}
                </button>
              </div>
            )}

            {!screen.cleared && <DailyBriefingCard onOpenTask={onOpenTask} />}
            {!screen.cleared && <OutboxRemindersCard items={outboxItems} tasks={tasks} onOpenTask={onOpenTask} onRefreshInbox={onRefreshInbox ?? onRefresh} />}

            {!llmConfigured && (
              <div className="studio-card p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Sparkles size={16} strokeWidth={1.6} style={{ color: 'var(--warn)' }} className="shrink-0" />
                  <span className="t-sm" style={{ color: 'var(--ink)' }}>
                    尚未配置大模型渠道，前往「偏好设置」填写密钥后即可开启对话与自动任务调度。
                  </span>
                </div>
                <button type="button" onClick={onOpenPreferences} className="px-4 py-1.5 btn-ink t-sm font-medium shrink-0">
                  前往配置
                </button>
              </div>
            )}

            {shownFeed.length === 0 && shownPending.length === 0 && (
              <div className="py-16 flex flex-col items-center gap-3 text-center">
                <PegasAvatar size={52} />
                <div className="t-heading" style={{ color: 'var(--ink)' }}>随时开口，剩下的交给我</div>
              </div>
            )}

            {feedModel.feed.map((item, idx) => {
              const itemKey = getFeedItemKey(item);
              if (screen.isHidden(itemKey)) return null;
              const day = formatDayLabel(item.at);
              const showDayDivider = Boolean(day && day !== prevDay);
              if (day) prevDay = day;

              return (
                <React.Fragment key={itemKey}>
                  {showDayDivider && (
                    <div className="flex items-center justify-center py-1">
                      <span className="px-2.5 py-0.5 rounded-full studio-well t-xs" style={{ color: 'var(--ink-3)' }}>{day}</span>
                    </div>
                  )}
                  <ConversationFeedItem
                    item={item}
                    idx={idx}
                    itemKey={itemKey}
                    feed={feedModel.feed}
                    tasks={tasks}
                    livenessByTask={livenessByTask}
                    deliveriesByTask={feedModel.deliveriesByTask}
                    progressByTask={feedModel.progressByTask}
                    userVersionsByGroup={feedModel.userVersionsByGroup}
                    replyTo={feedModel.replyToByKey.get(itemKey)}
                    latestKeyByTask={feedModel.latestKeyByTask}
                    roundInfoByEventId={feedModel.roundInfoByEventId}
                    visibleDeliveryTaskIds={feedModel.visibleDeliveryTaskIds}
                    highlighted={highlightedKey === itemKey}
                    routingV3={routingV3}
                    projectName={projectName}
                    onJumpToKey={jumpToKey}
                    onOpenTask={onOpenTask}
                    onOpenDelivery={onOpenDelivery}
                    onSteerTask={selectTargetTask}
                    onConvertToTask={convertToTask}
                    onRefresh={onRefresh}
                  />
                </React.Fragment>
              );
            })}

            {shownPending.map((m) => (
              <PendingConversationMessage key={m.id} text={m.text} preview={m.preview} status={m.status} error={m.error}
                retryLabel={m.retryAsNew ? '重新发送' : routingV3 || m.attachments.length > 0 ? '直接重试' : '回填重试'}
                onRetry={() => retryMessage(m)}
              />
            ))}

            <div ref={bottomRef} />
          </div>
        </div>

        {!routingV3 && !screen.cleared && <div className="px-4 sm:px-6 pt-1.5 shrink-0" style={{ background: 'var(--bg)' }}>
          <LiveActionTray
            approvals={approvals}
            tasks={tasks}
            composerFocused={composerFocused}
            onFocusTask={onOpenTask}
            onRefresh={onRefresh}
          />
        </div>}

        <ComposerBar
          routingV3={routingV3}
          draft={draft}
          onDraftChange={setDraft}
          projects={projects}
          tasks={tasks}
          targetTask={targetTask}
          steerMode={steerMode}
          onSteerModeChange={updateMode}
          onClearTarget={clearTarget}
          onFocusChange={setComposerFocused}
          approvalPolicy={approvalPolicy}
          sending={sendingAny}
          deliveryNotice={composerNotice}
          onSubmit={submitDraft}
          onQuickSetting={onQuickSetting}
        />
      </div>
    </div>
  );
};
