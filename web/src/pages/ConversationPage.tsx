import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Sparkles, AlertTriangle } from 'lucide-react';
import type { Project, Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';
import {
  ApiError,
  pegasApi,
  type ApprovalPolicy,
  type ExecutorHealthItem,
  type PendingApprovalItem,
  type UploadedAttachment,
} from '../api/client.js';
import { ComposerBar } from '../components/ComposerBar.js';
import { ActiveTaskDock } from '../components/studio/ActiveTaskDock.js';
import { ConversationFeedItem } from '../components/studio/ConversationFeedItem.js';
import { LiveActionTray } from '../components/studio/LiveActionTray.js';
import { buildConversationFeed, getFeedItemKey } from '../components/studio/conversation-feed.js';
import { describeWatchdogNotice } from '../components/studio/watchdog-notice.js';

export interface ConversationPageProps {
  timeline: TimelineEvent[];
  hasMoreTimeline?: boolean;
  loadingOlderTimeline?: boolean;
  onLoadOlderTimeline?: () => void;
  tasks: Task[];
  projects: Project[];
  approvals: PendingApprovalItem[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  archivedTaskIds?: Set<string>;
  hasApiKey: boolean;
  routingV3?: boolean;
  defaultExecutor: string;
  executors: ExecutorHealthItem[];
  approvalPolicy: ApprovalPolicy;
  onOpenTask: (task: Task) => void;
  onOpenDelivery: (taskId: string, eventId: string) => void;
  onOpenPreferences: () => void;
  onQuickSetting: (patch: { defaultExecutor?: string; approvalPolicy?: ApprovalPolicy }) => Promise<void>;
  onRefresh: () => void;
}

interface OptimisticMsg {
  id: string;
  rawText: string;
  text: string;
  attachments: UploadedAttachment[];
  targetTaskId: string | null;
  expectedRunId?: string | null;
  steerMode: 'append' | 'steer' | 'supersede';
  overrideMode: 'auto' | 'task';
  status: 'sending' | 'saved' | 'error';
  error?: string;
  preview?: string;
  replyEventId?: string;
  retryAsNew?: boolean;
}

const EMPTY_TASK_ID_SET = new Set<string>();
const CONVERSATION_DRAFT_KEY = 'pegas:conversation-draft:v1';
const loadDraft = (): string => { try { return localStorage.getItem(CONVERSATION_DRAFT_KEY) ?? ''; } catch { return ''; } };
const saveDraft = (val: string): void => { try { if (val) localStorage.setItem(CONVERSATION_DRAFT_KEY, val); else localStorage.removeItem(CONVERSATION_DRAFT_KEY); } catch { /* ignore */ } };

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
  livenessByTask,
  archivedTaskIds = EMPTY_TASK_ID_SET,
  hasApiKey,
  routingV3 = false,
  defaultExecutor,
  executors,
  approvalPolicy,
  onOpenTask,
  onOpenDelivery,
  onOpenPreferences,
  onQuickSetting,
  onRefresh,
}) => {
  const [draft, setDraftState] = useState(loadDraft);
  const [optimistic, setOptimistic] = useState<OptimisticMsg[]>([]);
  const [targetTaskId, setTargetTaskId] = useState<string | null>(null);
  const [steerMode, setSteerMode] = useState<'append' | 'steer' | 'supersede'>('append');
  const [composerFocused, setComposerFocused] = useState(false);
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const followsReply = useRef(true);

  const setDraft = (v: string) => {
    setDraftState(v);
    saveDraft(v);
  };

  const projectName = (id: string | null) => projects.find((p) => p.id === id)?.name ?? undefined;
  const targetTask = useMemo(
    () => (targetTaskId ? tasks.find((t) => t.id === targetTaskId) ?? null : null),
    [targetTaskId, tasks],
  );

  const filteredTimeline = useMemo(() => {
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    return timeline.filter((ev) => {
      if (ev.kind !== 'task_card') return true;
      const linked = ev.taskId ? taskById.get(ev.taskId) : undefined;
      const snap = ev.taskId ? livenessByTask[ev.taskId] : undefined;
      return describeWatchdogNotice(ev, linked, snap).isStalledNotice;
    });
  }, [timeline, tasks, livenessByTask]);

  const feedModel = useMemo(() => buildConversationFeed(filteredTimeline, tasks, routingV3), [filteredTimeline, tasks, routingV3]);
  const savedRequestIds = useMemo(() => new Set(timeline.flatMap((event) =>
    event.kind === 'user_message' && event.sourceChannel === 'web' && typeof event.metadata.clientMessageId === 'string'
      ? [event.metadata.clientMessageId]
      : [],
  )), [timeline]);
  const savedEventIds = useMemo(() => new Set(timeline.map((event) => event.id)), [timeline]);
  const isSaved = (message: OptimisticMsg) => savedRequestIds.has(message.id)
    || Boolean(message.replyEventId && savedEventIds.has(message.replyEventId));
  const visibleOptimistic = optimistic.filter((message) => !isSaved(message));
  const previewLength = visibleOptimistic.reduce((length, message) => length + (message.preview?.length ?? 0), 0);

  useEffect(() => {
    setOptimistic((messages) => {
      const pending = messages.filter((message) => !savedRequestIds.has(message.id)
        && !(message.replyEventId && savedEventIds.has(message.replyEventId)));
      return pending.length === messages.length ? messages : pending;
    });
  }, [savedEventIds, savedRequestIds]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller && previewLength > 0 && followsReply.current) scroller.scrollTop = scroller.scrollHeight;
  }, [previewLength]);

  const selectTargetTask = (task: Task) => {
    setTargetTaskId((prev) => {
      if (prev !== task.id) setSteerMode(routingV3 ? 'steer' : 'append');
      return task.id;
    });
  };

  useEffect(() => {
    if (followsReply.current) bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [optimistic.length]);

  const jumpToKey = (targetKey: string) => {
    const container = scrollRef.current;
    if (!container) return;
    const target = container.querySelector<HTMLElement>(`[data-feed-key="${CSS.escape(targetKey)}"]`);
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedKey(targetKey);
    window.setTimeout(() => {
      setHighlightedKey((prev) => (prev === targetKey ? null : prev));
    }, 1400);
  };

  const sendOptimistic = async (
    text: string,
    attachments: UploadedAttachment[],
    overrideMode: 'auto' | 'task' = 'auto',
    opts?: { ignoreTarget?: boolean; explicitTargetId?: string | null; explicitSteerMode?: 'append' | 'steer' | 'supersede'; requestId?: string; expectedRunId?: string | null },
  ) => {
    const resolvedTargetId = opts?.ignoreTarget ? null : (opts?.explicitTargetId !== undefined ? opts.explicitTargetId : targetTaskId);
    const activeTarget = resolvedTargetId ? tasks.find((t) => t.id === resolvedTargetId) ?? null : null;
    const modeToUse = opts?.explicitSteerMode ?? (routingV3 && !resolvedTargetId ? 'steer' : steerMode);
    const expectedRunId = opts?.requestId ? opts.expectedRunId : activeTarget?.activeRunId;
    if (!opts?.ignoreTarget) setTargetTaskId(null);
    const tempId = opts?.requestId ?? `opt-${crypto.randomUUID()}`;
    const display = text || `已上传 ${attachments.length} 个附件`;
    followsReply.current = true;
    setOptimistic((prev) => [
      ...prev.filter((message) => message.id !== tempId),
      { id: tempId, rawText: text, text: display, attachments, targetTaskId: resolvedTargetId, expectedRunId, steerMode: modeToUse, overrideMode, status: 'sending' },
    ]);
    try {
      if (routingV3) {
        const receipt = await pegasApi.sendMessage(text, overrideMode, attachments, {
          taskId: resolvedTargetId ?? undefined, clientMessageId: tempId, deliveryIntent: modeToUse, expectedRunId,
        }, !resolvedTargetId && overrideMode === 'auto' ? (delta) => {
          setOptimistic((prev) => prev.map((message) => message.id === tempId
            ? { ...message, preview: (message.preview ?? '') + delta }
            : message));
        } : undefined);
        setOptimistic((prev) => prev.flatMap((message) => message.id !== tempId ? [message]
          : message.preview && receipt.reply && receipt.replyEventId
            ? [{ ...message, preview: receipt.reply, replyEventId: receipt.replyEventId, status: 'saved' as const }]
            : []));
      } else if (activeTarget && activeTarget.status === 'running' && attachments.length === 0) {
        await pegasApi.steerTask(activeTarget.id, text, modeToUse, activeTarget.activeRunId);
      } else if (resolvedTargetId) {
        await pegasApi.sendMessage(text, overrideMode, attachments, { taskId: resolvedTargetId });
      } else {
        await pegasApi.sendMessage(text, overrideMode, attachments);
      }
      if (!routingV3) setOptimistic((prev) => prev.filter((m) => m.id !== tempId));
      onRefresh();
    } catch (err) {
      const retryAsNew = err instanceof ApiError && err.code === 'chat_reply_interrupted';
      const msg = retryAsNew ? '这次回复已中断。重新发送会发起一次新的模型请求。'
        : err instanceof Error ? err.message : String(err);
      setOptimistic((prev) => prev.map((m) => (m.id === tempId ? { ...m, status: 'error', error: msg, retryAsNew } : m)));
      onRefresh();
    }
  };

  const sendingAny = optimistic.some((m) => m.status === 'sending');
  let prevDay = '';

  return (
    <div className="flex h-full overflow-hidden relative">
      <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
        <div ref={scrollRef} className="flex-1 overflow-y-auto clean-scroll px-4 sm:px-6 py-5" onScroll={(event) => {
          const element = event.currentTarget;
          followsReply.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
        }}>
          <div className="max-w-[740px] mx-auto space-y-5">
            {hasMoreTimeline && onLoadOlderTimeline && (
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

            {!hasApiKey && (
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

            {feedModel.feed.length === 0 && visibleOptimistic.length === 0 && approvals.length === 0 && (
              <div className="py-16 text-center space-y-2">
                <div className="t-heading" style={{ color: 'var(--ink)' }}>随时开口，剩下的交给我</div>
                <div className="t-sm max-w-md mx-auto" style={{ color: 'var(--ink-3)' }}>
                  直接说话，Pegas Router 自动判断归属；点击任务药丸可进入单列多轮聚焦视图。
                </div>
              </div>
            )}

            {feedModel.feed.map((item, idx) => {
              const itemKey = getFeedItemKey(item);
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
                    onConvertToTask={(text) => void sendOptimistic(text, [], 'task', { ignoreTarget: true })}
                    onRefresh={onRefresh}
                  />
                </React.Fragment>
              );
            })}

            {visibleOptimistic.map((m) => (
              <div key={m.id} className="flex flex-col items-end gap-1">
                <div
                  className="max-w-[82%] rounded-[20px] rounded-br-[6px] px-4 py-2.5 t-body whitespace-pre-wrap opacity-85"
                  style={{ background: 'var(--bg-user)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
                >
                  {m.text}
                </div>
                {m.preview && (
                  <div className="self-stretch whitespace-pre-wrap break-words t-body text-[var(--ink)]" aria-busy={m.status === 'sending'}>
                    {m.preview}
                  </div>
                )}
                {m.status === 'sending' && (
                  <span role="status" className="t-xs" style={{ color: 'var(--ink-3)' }}>{m.preview ? '正在回复…' : '正在路由…'}</span>
                )}
                {m.status === 'error' && (
                  <div className="flex items-center gap-2 t-sm" style={{ color: 'var(--danger)' }}>
                    <AlertTriangle size={14} strokeWidth={1.6} />
                    <span>发送失败：{m.error}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setOptimistic((prev) => prev.filter((x) => x.id !== m.id));
                        if (routingV3 || m.attachments.length > 0) {
                          void sendOptimistic(m.rawText, m.attachments, m.overrideMode, {
                            explicitTargetId: m.targetTaskId,
                            explicitSteerMode: m.steerMode,
                            requestId: m.retryAsNew ? undefined : m.id,
                            expectedRunId: m.expectedRunId,
                          });
                        } else {
                          setTargetTaskId(m.targetTaskId);
                          setSteerMode(m.targetTaskId ? m.steerMode : 'append');
                          setDraft(m.rawText);
                        }
                      }}
                      className="underline"
                    >
                      {m.retryAsNew ? '重新发送' : routingV3 || m.attachments.length > 0 ? '直接重试' : '回填重试'}
                    </button>
                  </div>
                )}
              </div>
            ))}

            <div ref={bottomRef} />
          </div>
        </div>

        <div className="px-4 sm:px-6 pt-1.5 shrink-0" style={{ background: 'var(--bg)' }}>
          <LiveActionTray
            approvals={approvals}
            tasks={tasks}
            composerFocused={composerFocused}
            onFocusTask={onOpenTask}
            onRefresh={onRefresh}
          />
          <ActiveTaskDock
            tasks={tasks}
            approvals={approvals}
            livenessByTask={livenessByTask}
            archivedTaskIds={archivedTaskIds}
            selectedTaskId={null}
            targetTaskId={targetTaskId}
            onOpenTask={onOpenTask}
            onSelectTarget={selectTargetTask}
          />
        </div>

        <ComposerBar
          draft={draft}
          onDraftChange={setDraft}
          projects={projects}
          tasks={tasks}
          targetTask={targetTask}
          steerMode={steerMode}
          onSteerModeChange={setSteerMode}
          onClearTarget={() => setTargetTaskId(null)}
          onFocusChange={setComposerFocused}
          defaultExecutor={defaultExecutor}
          executors={executors}
          approvalPolicy={approvalPolicy}
          sending={sendingAny}
          onSubmit={(text, attachments) => void sendOptimistic(text, attachments, 'auto')}
          onQuickSetting={onQuickSetting}
        />
      </div>
    </div>
  );
};
