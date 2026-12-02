import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Sparkles, AlertTriangle } from 'lucide-react';
import type { Project, Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';
import {
  pegasApi,
  type ApprovalPolicy,
  type ExecutorHealthItem,
  type PendingApprovalItem,
  type UploadedAttachment,
} from '../api/client.js';
import { ComposerBar } from '../components/ComposerBar.js';
import { MarkdownView } from '../components/MarkdownView.js';
import { ConversationApprovals } from '../components/studio/ConversationApprovals.js';
import { RunFeedbackBar } from '../components/studio/RunFeedbackBar.js';
import { LiveRunCard, RunHistoryCard, WatchdogNoticeCard } from '../components/studio/ConversationRunCards.js';
import {
  DeliveryVersionCard,
  PriorDeliveryCollapse,
  StandaloneProgressCard,
  UserMessageBubble,
} from '../components/studio/ConversationMessageCards.js';
import { buildConversationFeed, getFeedItemKey, shouldShowSteerReceipt } from '../components/studio/conversation-feed.js';
import { TaskFocusPane } from '../components/studio/TaskFocusPane.js';
import type { ActivityEntry } from '../components/studio/run-activity-grouping.js';
import type { ToolCallItem } from '../components/tool-trace/RunToolTrace.js';

export interface ConversationPageProps {
  timeline: TimelineEvent[];
  tasks: Task[];
  projects: Project[];
  approvals: PendingApprovalItem[];
  toolsByTask: Record<string, ToolCallItem[]>;
  activityByTask?: Record<string, ActivityEntry[]>;
  deltasByTask?: Record<string, string>;
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  hasApiKey: boolean;
  defaultExecutor: string;
  executors: ExecutorHealthItem[];
  approvalPolicy: ApprovalPolicy;
  onOpenTask: (task: Task) => void;
  onOpenPreferences: () => void;
  onQuickSetting: (patch: { defaultExecutor?: string; approvalPolicy?: ApprovalPolicy }) => Promise<void>;
  onRefresh: () => void;
}

interface OptimisticMsg {
  id: string;
  text: string;
  attachments: UploadedAttachment[];
  status: 'sending' | 'error';
  error?: string;
}

const CONVERSATION_DRAFT_KEY = 'pegas:conversation-draft:v1';
const loadDraft = (): string => { try { return localStorage.getItem(CONVERSATION_DRAFT_KEY) ?? ''; } catch { return ''; } };
const saveDraft = (val: string): void => { try { if (val) localStorage.setItem(CONVERSATION_DRAFT_KEY, val); else localStorage.removeItem(CONVERSATION_DRAFT_KEY); } catch { /* ignore */ } };

export const ConversationPage: React.FC<ConversationPageProps> = ({
  timeline,
  tasks,
  projects,
  approvals,
  toolsByTask,
  activityByTask = {},
  deltasByTask = {},
  livenessByTask,
  hasApiKey,
  defaultExecutor,
  executors,
  approvalPolicy,
  onOpenTask,
  onOpenPreferences,
  onQuickSetting,
  onRefresh,
}) => {
  const [draft, setDraftState] = useState(loadDraft);
  const [optimistic, setOptimistic] = useState<OptimisticMsg[]>([]);
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const setDraft = (v: string) => {
    setDraftState(v);
    saveDraft(v);
  };

  const projectName = (id: string | null) => projects.find((p) => p.id === id)?.name ?? undefined;
  const focusedTask = useMemo(
    () => (focusedTaskId ? tasks.find((t) => t.id === focusedTaskId) ?? null : null),
    [focusedTaskId, tasks],
  );

  const { feed, deliveriesByTask, progressByTask, userVersionsByGroup, replyToByKey, latestKeyByTask, roundInfoByEventId, visibleDeliveryTaskIds } = useMemo(
    () => buildConversationFeed(timeline, tasks),
    [timeline, tasks],
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [optimistic.length]);

  useEffect(() => {
    if (!focusedTaskId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFocusedTaskId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [focusedTaskId]);

  const focusTask = (task: Task) => setFocusedTaskId(task.id);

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

  const sendOptimistic = async (text: string, attachments: UploadedAttachment[], overrideMode: 'auto' | 'task' = 'auto') => {
    const tempId = `opt-${Date.now().toString(36)}`;
    const display = text || `已上传 ${attachments.length} 个附件`;
    setOptimistic((prev) => [...prev, { id: tempId, text: display, attachments, status: 'sending' }]);
    try {
      await pegasApi.sendMessage(text, overrideMode, attachments);
      setOptimistic((prev) => prev.filter((m) => m.id !== tempId));
      onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOptimistic((prev) => prev.map((m) => (m.id === tempId ? { ...m, status: 'error', error: msg } : m)));
    }
  };

  const sendingAny = optimistic.some((m) => m.status === 'sending');
  const renderLiveRunCard = (task: Task, started: boolean, itemKey: string) => (
    <div key={itemKey} data-feed-key={itemKey} className="space-y-2">
      <LiveRunCard
        task={task}
        started={started}
        projectName={projectName(task.projectId)}
        tools={toolsByTask[task.id] ?? []}
        activity={(activityByTask[task.id] ?? []).filter((a) => !task.activeRunId || a.runId === task.activeRunId)}
        progressEvents={progressByTask.get(task.id) ?? []}
        liveDelta={deltasByTask[task.id]}
        liveness={livenessByTask[task.id]}
        replyTo={replyToByKey.get(itemKey)}
        focused={focusedTaskId === task.id}
        onJumpToKey={jumpToKey}
        onOpenTask={focusTask}
        onRefresh={onRefresh}
      />
      {!visibleDeliveryTaskIds.has(task.id) && (
        <PriorDeliveryCollapse deliveries={deliveriesByTask.get(task.id) ?? []} />
      )}
    </div>
  );

  return (
    <div className="flex h-full overflow-hidden relative">
      {/* Left: Main Causal Pulse Channel */}
      <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
        <div ref={scrollRef} className="flex-1 overflow-y-auto clean-scroll px-4 sm:px-6 py-6">
          <div className={`${focusedTask ? 'max-w-[680px]' : 'max-w-[740px]'} mx-auto space-y-5`}>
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

            {feed.length === 0 && optimistic.length === 0 && approvals.length === 0 && (
              <div className="py-16 text-center space-y-2">
                <div className="t-heading" style={{ color: 'var(--ink)' }}>随时开口，剩下的交给我</div>
                <div className="t-sm max-w-md mx-auto" style={{ color: 'var(--ink-3)' }}>
                  随口问答直接回复；需要动手的委托自动转为一等公民 Task 在后台推进，点击卡片可在右侧展开单事上下文。
                </div>
              </div>
            )}

            {feed.map((item, idx) => {
              const itemKey = getFeedItemKey(item);
              const isHighlighted = highlightedKey === itemKey;
              const wrapClass = isHighlighted ? 'rounded-[16px] ring-2 ring-[var(--brand)] p-1 -m-1 tr-fast' : '';

              if (item.kind === 'task') {
                return <div key={itemKey} className={wrapClass}>{renderLiveRunCard(item.task, false, itemKey)}</div>;
              }

              const ev = item.ev;
              const replyTo = replyToByKey.get(itemKey);
              const isSuperseded = Boolean(ev.taskId && latestKeyByTask.get(ev.taskId) && latestKeyByTask.get(ev.taskId) !== itemKey);

              if (ev.kind === 'budget_progress') {
                const linked = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : undefined;
                return (
                  <div key={itemKey} data-feed-key={itemKey} className={wrapClass}>
                    <StandaloneProgressCard
                      event={ev}
                      task={linked}
                      projectName={linked ? projectName(linked.projectId) : undefined}
                      replyTo={replyTo}
                      focused={Boolean(linked && focusedTaskId === linked.id)}
                      muted={isSuperseded}
                      onJumpToKey={jumpToKey}
                      onOpenTask={focusTask}
                    />
                  </div>
                );
              }
              if (ev.kind === 'run_started' || ev.kind === 'run_failed') {
                const task = tasks.find((candidate) => candidate.id === ev.taskId);
                if (ev.kind === 'run_started' && task?.status === 'running' && task.activeRunId === ev.runId) {
                  return <div key={itemKey} className={wrapClass}>{renderLiveRunCard(task, true, itemKey)}</div>;
                }
                return (
                  <div key={itemKey} data-feed-key={itemKey} className={wrapClass}>
                    <RunHistoryCard
                      event={ev}
                      task={task}
                      replyTo={replyTo}
                      onJumpToKey={jumpToKey}
                      onOpenTask={focusTask}
                      onRefresh={onRefresh}
                    />
                  </div>
                );
              }
              if (ev.kind === 'task_card') {
                const linked = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : undefined;
                return (
                  <div key={itemKey} data-feed-key={itemKey} className={wrapClass}>
                    <WatchdogNoticeCard
                      event={ev}
                      task={linked}
                      liveness={ev.taskId ? livenessByTask[ev.taskId] : undefined}
                      onOpenTask={focusTask}
                    />
                  </div>
                );
              }
              const meta = (ev.metadata ?? {}) as { sourceUserText?: string };

              if (ev.kind === 'user_message') {
                const groupId = typeof ev.metadata?.editGroupId === 'string' ? ev.metadata.editGroupId : ev.id;
                const linked = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : undefined;
                return (
                  <div key={groupId} data-feed-key={itemKey} className={wrapClass}>
                    <UserMessageBubble
                      versions={userVersionsByGroup.get(groupId) ?? [ev]}
                      linkedTask={linked}
                      showSteerReceipt={Boolean(linked && shouldShowSteerReceipt(feed, idx, ev))}
                      onOpenTask={focusTask}
                      onRefresh={onRefresh}
                    />
                  </div>
                );
              }

              if (ev.kind === 'delivery_card') {
                const linked = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : undefined;
                const group = ev.taskId ? (deliveriesByTask.get(ev.taskId) ?? [ev]) : [ev];
                return (
                  <div key={itemKey} data-feed-key={itemKey} className={wrapClass}>
                    <DeliveryVersionCard
                      deliveries={group}
                      pinnedEvent={ev}
                      roundInfo={roundInfoByEventId.get(ev.id)}
                      progressEvents={ev.taskId ? (progressByTask.get(ev.taskId) ?? []) : []}
                      task={linked}
                      projectName={linked ? projectName(linked.projectId) : undefined}
                      replyTo={replyTo}
                      focused={Boolean(linked && focusedTaskId === linked.id)}
                      muted={isSuperseded}
                      onJumpToKey={jumpToKey}
                      onOpenTask={focusTask}
                      onRefresh={onRefresh}
                    />
                  </div>
                );
              }

              // Borderless Pegas assistant reply directly on canvas
              return (
                <div key={ev.id} data-feed-key={itemKey} className={`space-y-2 ${wrapClass}`}>
                  <div className="t-body" style={{ color: 'var(--ink)' }}>
                    <MarkdownView text={ev.content} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <RunFeedbackBar runId={ev.runId ?? `evt:${ev.id}`} taskId={ev.taskId} eventId={ev.id} />
                    {!ev.taskId && meta.sourceUserText && (
                      <button
                        type="button"
                        onClick={() => void sendOptimistic(meta.sourceUserText!, [], 'task')}
                        className="inline-flex items-center gap-1 t-sm hover:underline"
                        style={{ color: 'var(--ink-3)' }}
                      >
                        <span>误判？转为后台任务执行</span>
                        <ArrowRight size={13} strokeWidth={1.6} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {/* Inline 3-Second Decision Cards for Pending Approvals & Human Interventions */}
            <ConversationApprovals
              approvals={approvals}
              tasks={tasks}
              projects={projects}
              onFocusTask={focusTask}
              onRefresh={onRefresh}
            />

            {/* Optimistic Messages */}
            {optimistic.map((m) => (
              <div key={m.id} className="flex flex-col items-end gap-1">
                <div
                  className="max-w-[82%] rounded-[20px] rounded-br-[6px] px-4 py-2.5 t-body whitespace-pre-wrap opacity-85"
                  style={{ background: 'var(--bg-user)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
                >
                  {m.text}
                </div>
                {m.status === 'sending' ? (
                  <span className="t-sm pulse-subtle" style={{ color: 'var(--ink-3)' }}>正在创建任务…</span>
                ) : (
                  <div className="flex items-center gap-2 t-sm" style={{ color: 'var(--danger)' }}>
                    <AlertTriangle size={14} strokeWidth={1.6} />
                    <span>发送失败：{m.error}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setOptimistic((prev) => prev.filter((x) => x.id !== m.id));
                        setDraft(m.text);
                      }}
                      className="underline"
                    >
                      回填重试
                    </button>
                  </div>
                )}
              </div>
            ))}

            <div ref={bottomRef} />
          </div>
        </div>

        <ComposerBar
          draft={draft}
          onDraftChange={setDraft}
          projects={projects}
          tasks={tasks}
          defaultExecutor={defaultExecutor}
          executors={executors}
          approvalPolicy={approvalPolicy}
          sending={sendingAny}
          onSubmit={(text, attachments) => void sendOptimistic(text, attachments, 'auto')}
          onQuickSetting={onQuickSetting}
        />
      </div>

      {/* Right: On-Demand Single-Task Focus Pane */}
      {focusedTask && (
        <TaskFocusPane
          task={focusedTask}
          projects={projects}
          tools={toolsByTask[focusedTask.id] ?? []}
          liveDelta={deltasByTask[focusedTask.id] ?? ''}
          liveness={livenessByTask[focusedTask.id]}
          onClose={() => setFocusedTaskId(null)}
          onExpandModal={() => {
            const target = focusedTask;
            setFocusedTaskId(null);
            onOpenTask(target);
          }}
          onRefresh={onRefresh}
        />
      )}
    </div>
  );
};
