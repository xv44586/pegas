import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, RotateCcw, Sparkles, AlertTriangle } from 'lucide-react';
import type { DecisionContext, Project, Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';
import {
  pegasApi,
  type ApprovalPolicy,
  type ExecutorHealthItem,
  type PendingApprovalItem,
  type UploadedAttachment,
} from '../api/client.js';
import { ComposerBar } from '../components/ComposerBar.js';
import { MarkdownView } from '../components/MarkdownView.js';
import { DecisionCard } from '../components/studio/DecisionCard.js';
import { RouterTracePanel, type RouterTraceData } from '../components/studio/RouterTracePanel.js';
import { RunFeedbackBar } from '../components/studio/RunFeedbackBar.js';
import { RunPlanCard } from '../components/studio/RunPlanCard.js';
import type { ToolCallItem } from '../components/tool-trace/RunToolTrace.js';

export interface ConversationPageProps {
  timeline: TimelineEvent[];
  tasks: Task[];
  projects: Project[];
  approvals: PendingApprovalItem[];
  toolsByTask: Record<string, ToolCallItem[]>;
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

type FeedItem =
  | { kind: 'event'; at: string; ev: TimelineEvent }
  | { kind: 'task'; at: string; task: Task };

const CONVERSATION_DRAFT_KEY = 'pegas:conversation-draft:v1';

function loadDraft(): string {
  try { return localStorage.getItem(CONVERSATION_DRAFT_KEY) ?? ''; } catch { return ''; }
}
function saveDraft(val: string): void {
  try {
    if (val) localStorage.setItem(CONVERSATION_DRAFT_KEY, val);
    else localStorage.removeItem(CONVERSATION_DRAFT_KEY);
  } catch { /* Keep draft in memory if storage is unavailable. */ }
}

function isLongText(text: string): boolean {
  return text.length > 300 || text.split('\n').length > 6;
}

export const ConversationPage: React.FC<ConversationPageProps> = ({
  timeline,
  tasks,
  projects,
  approvals,
  toolsByTask,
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
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const setDraft = (v: string) => {
    setDraftState(v);
    saveDraft(v);
  };

  const projectName = (id: string | null) => projects.find((p) => p.id === id)?.name ?? undefined;

  const { feed, deliveryCountByTask } = useMemo(() => {
    const latestDeliv = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const ev of timeline) {
      if (ev.kind === 'delivery_card' && ev.taskId) {
        latestDeliv.set(ev.taskId, ev.id);
        counts.set(ev.taskId, (counts.get(ev.taskId) ?? 0) + 1);
      }
    }
    const items: FeedItem[] = [];
    for (const ev of timeline) {
      if (ev.taskId && ev.kind === 'assistant_reply' && ev.content.startsWith('任务执行失败：')) continue;
      if (ev.kind === 'delivery_card' && ev.taskId) {
        if (latestDeliv.get(ev.taskId) !== ev.id) continue;
        const linked = tasks.find((t) => t.id === ev.taskId);
        if (linked && (linked.status === 'running' || linked.status === 'queued' || linked.status === 'waiting_approval')) continue;
      }
      items.push({ kind: 'event', at: ev.createdAt, ev });
    }
    for (const task of tasks) {
      if (task.status === 'running' || task.status === 'queued') {
        items.push({ kind: 'task', at: task.updatedAt || task.createdAt, task });
      }
    }
    return { feed: items.sort((a, b) => a.at.localeCompare(b.at)), deliveryCountByTask: counts };
  }, [timeline, tasks]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [optimistic.length]);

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

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="flex-1 overflow-y-auto clean-scroll px-4 sm:px-6 py-6">
        <div className="max-w-[740px] mx-auto space-y-5">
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
                随口问答直接回复；需要动手的委托自动转为一等公民 Task 在后台推进，并由 Watchdog 实时守护。
              </div>
            </div>
          )}

          {feed.map((item) => {
            if (item.kind === 'task') {
              const t = item.task;
              const snap = livenessByTask[t.id];
              if (snap?.health === 'stalled') {
                return (
                  <DecisionCard
                    key={`stalled-${t.id}`}
                    badge="Watchdog 告警"
                    title={t.title}
                    meta={`${projectName(t.projectId) ?? '独立事项'} · ${t.executorId} · 已静默 ${snap.lastActivityAgoSec}s`}
                    fallbackBackground={`任务已运行 ${Math.floor(snap.elapsedSec / 60)} 分钟，卡在「${snap.currentPhase}」，进程${snap.processAlive ? '存活但无输出' : '已失联'}。`}
                    fallbackDecision="请选择如何恢复该后台任务"
                    fallbackImpact="中止或切换兜底不会丢失历史审计日志，可随时从单事档案追踪"
                    rawCommand={snap.tailPreview || undefined}
                    actions={[
                      { id: 'wait', label: '继续等待 5 分钟', variant: 'secondary', onClick: () => void pegasApi.probeTask(t.id) },
                      { id: 'retry', label: '中止并重跑', variant: 'primary', onClick: () => void pegasApi.reopenTask(t.id).then(onRefresh) },
                      { id: 'builtin', label: 'builtin 兜底', variant: 'secondary', onClick: () => void pegasApi.reopenTask(t.id, undefined, 'builtin').then(onRefresh) },
                    ]}
                    onOpenArchive={() => onOpenTask(t)}
                  />
                );
              }
              return (
                <RunPlanCard
                  key={`run-${t.id}`}
                  task={t}
                  projectName={projectName(t.projectId)}
                  tools={toolsByTask[t.id] ?? []}
                  liveness={snap}
                  onOpenArchive={() => onOpenTask(t)}
                  onProbeNow={() => void pegasApi.probeTask(t.id)}
                />
              );
            }

            const ev = item.ev;
            const meta = (ev.metadata ?? {}) as {
              routerTrace?: RouterTraceData;
              routedTo?: string;
              sourceUserText?: string;
              attachments?: UploadedAttachment[];
              decisionContext?: DecisionContext;
            };

            if (ev.kind === 'user_message') {
              return (
                <div key={ev.id} className="flex flex-col items-end gap-1.5">
                  <div
                    className="max-w-[82%] rounded-[20px] rounded-br-[6px] px-4 py-2.5 t-body whitespace-pre-wrap"
                    style={{ background: 'var(--bg-user)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
                  >
                    <div>{ev.content}</div>
                    {Array.isArray(meta.attachments) && meta.attachments.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-2">
                        {meta.attachments.map((att) => (
                          <span key={att.id} className="px-2.5 py-0.5 rounded-full studio-well t-sm t-mono">{att.originalName}</span>
                        ))}
                      </div>
                    )}
                  </div>
                  {meta.routerTrace && <RouterTracePanel trace={meta.routerTrace} routedTo={meta.routedTo} />}
                </div>
              );
            }

            if (ev.kind === 'delivery_card') {
              const linked = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : undefined;
              const long = isLongText(ev.content);
              const expanded = !!expandedIds[ev.id];
              const runIdForFeedback = ev.runId ?? linked?.activeRunId ?? `evt:${ev.id}`;
              const runRound = Math.max(ev.taskId ? (deliveryCountByTask.get(ev.taskId) ?? 1) : 1, (linked?.reopenedCount ?? 0) + 1);
              const isBlocked = /^BLOCKED\b/i.test(ev.content.trim()) || linked?.status === 'failed';
              return (
                <article key={ev.id} className="studio-card p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: isBlocked ? 'var(--warn)' : 'var(--ok)' }} />
                      <span className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>
                        {linked ? linked.title : '任务交付完成'}
                      </span>
                      {runRound > 1 && linked && (
                        <button
                          type="button"
                          onClick={() => onOpenTask(linked)}
                          className="px-2 py-0.5 rounded-full studio-well t-sm t-num shrink-0 hover-soft"
                          style={{ color: 'var(--ink-2)' }}
                          title="点击查看全部历史运行记录"
                        >
                          第 {runRound} 轮
                        </button>
                      )}
                      {linked && (
                        <span className="t-sm t-mono shrink-0" style={{ color: 'var(--ink-3)' }}>
                          {projectName(linked.projectId) ? `${projectName(linked.projectId)} · ` : ''}{linked.executorId}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {linked && (
                        <>
                          <button type="button" onClick={() => void pegasApi.reopenTask(linked.id).then(onRefresh)} className="px-3 py-1 btn-sec t-sm inline-flex items-center gap-1">
                            <RotateCcw size={13} strokeWidth={1.6} />
                            <span>重跑</span>
                          </button>
                          <button type="button" onClick={() => onOpenTask(linked)} className="px-3.5 py-1 btn-ink t-sm font-medium">
                            完整档案
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  <div className={!expanded && long ? 'max-h-36 overflow-hidden relative' : ''}>
                    <MarkdownView text={ev.content} />
                  </div>
                  {long && (
                    <button
                      type="button"
                      onClick={() => setExpandedIds((p) => ({ ...p, [ev.id]: !p[ev.id] }))}
                      className="t-sm font-medium hover:underline"
                      style={{ color: 'var(--brand)' }}
                    >
                      {expanded ? '收起全文' : '展开全部交付说明'}
                    </button>
                  )}
                  <div className="pt-2 border-t flex flex-wrap items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
                    <RunFeedbackBar runId={runIdForFeedback} taskId={ev.taskId} eventId={ev.id} />
                  </div>
                </article>
              );
            }

            // Borderless Pegas assistant reply directly on canvas
            return (
              <div key={ev.id} className="space-y-2">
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
          {approvals.map((a) => {
            const linked = tasks.find((t) => t.id === a.taskId);
            const isHuman = a.actionKind === 'human_intervention';
            return (
              <DecisionCard
                key={a.id}
                badge={isHuman ? '需要人工介入' : '待你授权'}
                title={linked?.title ?? a.actionKind}
                meta={linked ? `${projectName(linked.projectId) ?? '独立事项'} · ${linked.executorId}` : a.actionKind}
                decisionContext={a.decisionContext}
                fallbackBackground={isHuman ? a.summary : `后台任务执行「${a.actionKind}」时命中安全门控，已挂起等待确认。`}
                fallbackDecision={a.summary}
                fallbackImpact={isHuman ? '补充说明并继续后将从断点续跑；中止将结束当前任务' : '批准后将从断点自动续跑；拒绝后当前动作被拦截'}
                rawCommand={a.payloadPreview}
                notePlaceholder={isHuman ? '补充路径、处理结果或指示后点「继续执行」（可选）…' : undefined}
                actions={[
                  { id: 'approve', label: isHuman ? '继续执行' : '批准执行', variant: 'primary', onClick: (note) => void pegasApi.resolveApproval(a.id, 'approved', note).then(onRefresh) },
                  { id: 'reject', label: isHuman ? '中止任务' : '拒绝', variant: 'danger', onClick: (note) => void pegasApi.resolveApproval(a.id, 'rejected', note).then(onRefresh) },
                ]}
                onOpenArchive={linked ? () => onOpenTask(linked) : undefined}
              />
            );
          })}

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
                <span className="t-sm" style={{ color: 'var(--ink-3)' }}>正在理解意图并路由…</span>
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
        onSubmit={(text, atts) => void sendOptimistic(text, atts)}
        onQuickSetting={onQuickSetting}
      />
    </div>
  );
};
