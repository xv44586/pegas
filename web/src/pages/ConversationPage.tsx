import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Project, Task, TimelineEvent } from '@pegas/contracts';
import {
  pegasApi,
  type ApprovalPolicy,
  type ExecutorHealthItem,
  type PendingApprovalItem,
  type UploadedAttachment,
} from '../api/client.js';
import { ComposerBar } from '../components/ComposerBar.js';
import { MarkdownView } from '../components/MarkdownView.js';
import { RunToolTrace, type ToolCallItem } from '../components/tool-trace/RunToolTrace.js';

export interface ConversationPageProps {
  timeline: TimelineEvent[];
  tasks: Task[];
  projects: Project[];
  approvals: PendingApprovalItem[];
  toolsByTask: Record<string, ToolCallItem[]>;
  hasApiKey: boolean;
  defaultExecutor: string;
  executors: ExecutorHealthItem[];
  approvalPolicy: ApprovalPolicy;
  onOpenTask: (task: Task) => void;
  onOpenSettings: () => void;
  onOpenReport: () => void;
  onQuickSetting: (patch: { defaultExecutor?: string; approvalPolicy?: ApprovalPolicy }) => Promise<void>;
  onRefresh: () => void;
}

interface RouterTraceData {
  stage: number | string;
  systemPrompt: string;
  userPrompt: string;
  rawResponse: string;
  decision?: { action?: string; confidence?: number };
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

function loadConversationDraft(): string {
  try {
    return localStorage.getItem(CONVERSATION_DRAFT_KEY) ?? '';
  } catch {
    return '';
  }
}

function saveConversationDraft(value: string): void {
  try {
    if (value) {
      localStorage.setItem(CONVERSATION_DRAFT_KEY, value);
    } else {
      localStorage.removeItem(CONVERSATION_DRAFT_KEY);
    }
  } catch {
    // Keep the in-memory draft usable when storage is unavailable.
  }
}

function isLongContent(text: string): boolean {
  return text.length > 240 || text.split('\n').length > 5;
}

export const ConversationPage: React.FC<ConversationPageProps> = ({
  timeline,
  tasks,
  projects,
  approvals,
  toolsByTask,
  hasApiKey,
  defaultExecutor,
  executors,
  approvalPolicy,
  onOpenTask,
  onOpenSettings,
  onOpenReport,
  onQuickSetting,
  onRefresh,
}) => {
  const [draft, setDraftState] = useState(loadConversationDraft);
  const [mode, setMode] = useState<'auto' | 'chat' | 'task'>('auto');
  const [optimistic, setOptimistic] = useState<OptimisticMsg[]>([]);
  const [expandedTaskIds, setExpandedTaskIds] = useState<Record<string, boolean>>({});
  const [expandedContentIds, setExpandedContentIds] = useState<Record<string, boolean>>({});
  const [openTraceIds, setOpenTraceIds] = useState<Record<string, boolean>>({});
  const [reopenNoteTaskId, setReopenNoteTaskId] = useState<string | null>(null);
  const [reopenNoteText, setReopenNoteText] = useState('');
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const approvalSectionRef = useRef<HTMLDivElement | null>(null);

  const setDraft = (value: string) => {
    setDraftState(value);
    saveConversationDraft(value);
  };

  const projectName = (id: string | null) => projects.find((p) => p.id === id)?.name ?? '独立任务';

  const activeTasks = useMemo(
    () => tasks.filter((t) => t.status === 'running' || t.status === 'waiting_approval' || t.status === 'clarifying'),
    [tasks],
  );

  const feed = useMemo<FeedItem[]>(() => {
    const items: FeedItem[] = [];
    for (const ev of timeline) {
      if (ev.taskId && ev.kind === 'assistant_reply' && ev.content.startsWith('任务执行失败：')) continue;
      items.push({ kind: 'event', at: ev.createdAt, ev });
    }
    for (const task of tasks) {
      items.push({ kind: 'task', at: task.createdAt, task });
    }
    return items.sort((a, b) => a.at.localeCompare(b.at));
  }, [timeline, tasks]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [optimistic.length]);

  const sendOptimistic = async (text: string, attachments: UploadedAttachment[], overrideMode?: 'auto' | 'chat' | 'task') => {
    const tempId = `opt-${Date.now().toString(36)}`;
    const display = text || `已上传 ${attachments.length} 个附件`;
    setOptimistic((prev) => [...prev, { id: tempId, text: display, attachments, status: 'sending' }]);
    try {
      await pegasApi.sendMessage(text, overrideMode ?? mode, attachments);
      setOptimistic((prev) => prev.filter((m) => m.id !== tempId));
      onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOptimistic((prev) => prev.map((m) => (m.id === tempId ? { ...m, status: 'error', error: msg } : m)));
    }
  };

  const handleReopenWithNote = async (taskId: string) => {
    const note = reopenNoteText.trim();
    if (!note) return;
    await pegasApi.reopenTask(taskId, note);
    setReopenNoteTaskId(null);
    setReopenNoteText('');
    onRefresh();
  };

  const renderRouterTracePanel = (id: string, trace: RouterTraceData) => (
    <div className="mt-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-950 text-slate-100 p-3 space-y-2 text-[11px] font-mono">
      <div className="flex items-center justify-between text-indigo-300">
        <span>Router Stage {String(trace.stage)} · action={trace.decision?.action ?? 'unknown'}</span>
        <button type="button" onClick={() => setOpenTraceIds((p) => ({ ...p, [id]: false }))} className="text-slate-400 hover:text-white">收起</button>
      </div>
      <div>
        <div className="text-[10px] text-slate-400 mb-0.5">System Prompt</div>
        <pre className="whitespace-pre-wrap break-words text-[10px] text-slate-200 max-h-24 overflow-y-auto">{trace.systemPrompt}</pre>
      </div>
      <div>
        <div className="text-[10px] text-slate-400 mb-0.5">User Prompt (含最近历史与项目)</div>
        <pre className="whitespace-pre-wrap break-words text-[10px] text-slate-200 max-h-36 overflow-y-auto">{trace.userPrompt}</pre>
      </div>
      <div>
        <div className="text-[10px] text-slate-400 mb-0.5">Raw Decision</div>
        <pre className="whitespace-pre-wrap break-words text-[10px] text-emerald-300 max-h-24 overflow-y-auto">{trace.rawResponse}</pre>
      </div>
    </div>
  );

  const sendingAny = optimistic.some((m) => m.status === 'sending');

  return (
    <div className="flex flex-col h-full bg-slate-50/70 dark:bg-slate-950">
      {(activeTasks.length > 0 || approvals.length > 0) && (
        <div className="border-b border-slate-200/80 dark:border-slate-800 bg-white/90 dark:bg-slate-900/90 backdrop-blur px-4 py-2">
          <div className="max-w-3xl mx-auto flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              {approvals.length > 0 && (
                <button
                  type="button"
                  onClick={() => approvalSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-200 font-medium hover:bg-amber-200/70 transition"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                  {approvals.length} 项待权限审批
                </button>
              )}
              {activeTasks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onOpenTask(t)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200/70 dark:border-indigo-800/70 text-indigo-700 dark:text-indigo-200 hover:bg-indigo-100/70 transition"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-pulse" />
                  <span className="max-w-[160px] truncate font-medium">{t.title}</span>
                  <span className="font-mono text-[10px] opacity-75">{t.executorId} · {(toolsByTask[t.id] ?? []).length}工具</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={onOpenReport}
              className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline shrink-0"
            >
              实时汇报 →
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 overflow-y-auto px-4 py-5 space-y-4">
        <div className="max-w-3xl mx-auto space-y-4">
          {!hasApiKey && (
            <div className="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-amber-800 dark:text-amber-200">尚未配置大模型渠道，配置后即可对话与自动调度任务。</span>
              <button type="button" onClick={onOpenSettings} className="px-3 py-1 rounded-lg bg-slate-900 dark:bg-indigo-500 text-white font-medium">
                前往配置 →
              </button>
            </div>
          )}

          {feed.length === 0 && optimistic.length === 0 && (
            <div className="p-10 rounded-2xl border border-dashed border-slate-300/80 dark:border-slate-700 text-center space-y-1.5 bg-white/60 dark:bg-slate-900/40">
              <div className="text-sm font-semibold text-slate-800 dark:text-slate-100">开始与 Pegas 对话或派发任务</div>
              <div className="text-xs text-slate-500">支持直接发问、贴图、拖入 PDF/Office 文档，或用下方快捷胶囊随时切换执行器与权限级别。</div>
            </div>
          )}

          {feed.map((item) => {
            if (item.kind === 'event') {
              const ev = item.ev;
              const meta = (ev.metadata ?? {}) as {
                routerTrace?: RouterTraceData;
                sourceUserText?: string;
                routedTo?: string;
                attachments?: UploadedAttachment[];
              };
              const trace = meta.routerTrace;

              if (ev.kind === 'user_message') {
                return (
                  <div key={ev.id} className="flex flex-col items-end gap-1">
                    <div className="max-w-[82%] rounded-2xl rounded-br-md px-4 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap bg-slate-900 text-white dark:bg-indigo-600 shadow-sm space-y-1.5">
                      <div>{ev.content}</div>
                      {Array.isArray(meta.attachments) && meta.attachments.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {meta.attachments.map((att) => (
                            <span key={att.id} className="px-2 py-0.5 rounded-md bg-white/15 text-[10px] font-mono">📎 {att.originalName}</span>
                          ))}
                        </div>
                      )}
                    </div>
                    {trace && (
                      <div className="max-w-[90%] w-full flex flex-col items-end">
                        <button
                          type="button"
                          onClick={() => setOpenTraceIds((p) => ({ ...p, [ev.id]: !p[ev.id] }))}
                          className="text-[10px] text-slate-400 hover:text-indigo-500 font-mono"
                        >
                          路由: {meta.routedTo ?? trace.decision?.action ?? 'auto'} · {openTraceIds[ev.id] ? '收起 Router Prompt' : '查看 Router Prompt'}
                        </button>
                        {openTraceIds[ev.id] && <div className="w-full">{renderRouterTracePanel(ev.id, trace)}</div>}
                      </div>
                    )}
                  </div>
                );
              }

              const long = isLongContent(ev.content);
              const expanded = !!expandedContentIds[ev.id];

              if (ev.kind === 'clarification_question') {
                return (
                  <div key={ev.id} className="flex justify-start">
                    <div className="max-w-[90%] w-full rounded-2xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/70 border-l-4 border-l-amber-500 p-4 shadow-sm space-y-2">
                      <div className="text-[11px] font-semibold text-amber-800 dark:text-amber-300">需要你确认</div>
                      <MarkdownView text={ev.content} />
                    </div>
                  </div>
                );
              }

              if (ev.kind === 'delivery_card') {
                const linked = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : undefined;
                return (
                  <div key={ev.id} className="flex justify-start">
                    <div className="max-w-[92%] w-full rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 border-l-4 border-l-emerald-500 p-4 shadow-sm space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-300">
                          ✓ 交付完成 {linked ? `· ${linked.title}` : ''}
                        </span>
                        <div className="flex items-center gap-2.5">
                          {long && (
                            <button type="button" onClick={() => setExpandedContentIds((p) => ({ ...p, [ev.id]: !p[ev.id] }))} className="text-[11px] text-slate-500 hover:text-indigo-600">
                              {expanded ? '收起' : '展开全文'}
                            </button>
                          )}
                          {linked && (
                            <button type="button" onClick={() => onOpenTask(linked)} className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline font-medium">
                              详情与审计 →
                            </button>
                          )}
                        </div>
                      </div>
                      <div className={`relative text-slate-800 dark:text-slate-200 ${long && !expanded ? 'max-h-28 overflow-hidden' : ''}`}>
                        <MarkdownView text={ev.content} />
                        {long && !expanded && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-white dark:from-slate-900 to-transparent" />}
                      </div>
                    </div>
                  </div>
                );
              }

              return (
                <div key={ev.id} className="flex justify-start">
                  <div className="max-w-[88%] w-full rounded-2xl rounded-bl-md px-4 py-3 bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 text-slate-800 dark:text-slate-200 shadow-sm space-y-2">
                    <div className="text-[10px] font-medium text-slate-400">Pegas · 问答</div>
                    <div className={`relative ${long && !expanded ? 'max-h-28 overflow-hidden' : ''}`}>
                      <MarkdownView text={ev.content} />
                      {long && !expanded && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-white dark:from-slate-900 to-transparent" />}
                    </div>
                    <div className="pt-1.5 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-2.5">
                        {long && (
                          <button type="button" onClick={() => setExpandedContentIds((p) => ({ ...p, [ev.id]: !p[ev.id] }))} className="text-slate-500 hover:text-indigo-600">
                            {expanded ? '收起' : '展开全文'}
                          </button>
                        )}
                        {trace && (
                          <button type="button" onClick={() => setOpenTraceIds((p) => ({ ...p, [ev.id]: !p[ev.id] }))} className="text-slate-400 hover:text-indigo-500 font-mono">
                            {openTraceIds[ev.id] ? '收起 Router Prompt' : '查看 Router Prompt'}
                          </button>
                        )}
                      </div>
                      {meta.sourceUserText && (
                        <button
                          type="button"
                          disabled={sendingAny}
                          onClick={() => void sendOptimistic(meta.sourceUserText!, [], 'task')}
                          className="px-2 py-0.5 rounded-lg bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900 font-medium"
                        >
                          误判？转为任务执行 →
                        </button>
                      )}
                    </div>
                    {trace && openTraceIds[ev.id] && renderRouterTracePanel(ev.id, trace)}
                  </div>
                </div>
              );
            }

            const task = item.task;
            const tools = toolsByTask[task.id] ?? [];
            const isOpen = !!expandedTaskIds[task.id] || task.status === 'running' || task.status === 'failed';
            const borderAccent = task.status === 'failed'
              ? 'border-l-rose-500'
              : task.status === 'running'
                ? 'border-l-indigo-500'
                : task.status === 'waiting_approval'
                  ? 'border-l-amber-500'
                  : 'border-l-slate-300 dark:border-l-slate-700';

            return (
              <div key={task.id} className={`rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 border-l-4 ${borderAccent} p-3.5 shadow-sm space-y-2.5`}>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`px-2 py-0.5 rounded-full font-medium shrink-0 ${task.status === 'completed' ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : task.status === 'failed' ? 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300' : task.status === 'waiting_approval' ? 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300' : 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300'}`}>
                      {task.status}
                    </span>
                    <span className="font-semibold truncate text-slate-800 dark:text-slate-100">{task.title}</span>
                    <span className="text-[11px] text-slate-400 shrink-0">{projectName(task.projectId)}</span>
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 shrink-0">{task.executorId}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {task.status !== 'running' && (
                      <>
                        <button type="button" onClick={() => void pegasApi.reopenTask(task.id).then(onRefresh)} className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 text-[11px]">重跑</button>
                        <button type="button" onClick={() => { setReopenNoteTaskId(reopenNoteTaskId === task.id ? null : task.id); setReopenNoteText(''); }} className="px-2 py-0.5 rounded-lg bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 text-[11px]">带要求重跑</button>
                      </>
                    )}
                    <button type="button" onClick={() => onOpenTask(task)} className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline font-medium">
                      {task.status === 'failed' ? '看报错 →' : '详情 →'}
                    </button>
                  </div>
                </div>

                {reopenNoteTaskId === task.id && (
                  <div className="flex gap-2">
                    <input
                      value={reopenNoteText}
                      onChange={(e) => setReopenNoteText(e.target.value)}
                      placeholder="输入补充要求或修正方向，直接重开 Run..."
                      className="flex-1 rounded-lg border border-indigo-300 dark:border-indigo-700 bg-transparent px-2.5 py-1 text-xs"
                    />
                    <button type="button" onClick={() => void handleReopenWithNote(task.id)} className="px-3 py-1 rounded-lg bg-indigo-600 text-white text-xs">立即重跑</button>
                  </div>
                )}

                {tools.length > 0 && (
                  <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/30 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setExpandedTaskIds((prev) => ({ ...prev, [task.id]: !isOpen }))}
                      className="w-full px-3 py-1.5 flex items-center justify-between text-[11px] hover:bg-slate-100/70 dark:hover:bg-slate-800/60"
                    >
                      <span className="font-semibold text-slate-600 dark:text-slate-300">Run 工具调用轨迹 · {tools.length} 次</span>
                      <span className="text-indigo-600 dark:text-indigo-400">{isOpen ? '收起' : '展开'}</span>
                    </button>
                    {isOpen && <div className="p-2.5 border-t border-slate-200/70 dark:border-slate-800"><RunToolTrace tools={tools} compact runStatus={task.status} /></div>}
                  </div>
                )}
              </div>
            );
          })}

          {approvals.length > 0 && (
            <div ref={approvalSectionRef} className="space-y-2.5">
              {approvals.map((a) => (
                <div key={a.id} className="rounded-2xl bg-amber-50/90 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 border-l-4 border-l-amber-500 p-4 shadow-sm space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-amber-900 dark:text-amber-200">⚠ 权限审批请求 · {a.actionKind}</span>
                    <span className="font-mono text-[10px] text-amber-700/80 dark:text-amber-300/80">{a.taskId}</span>
                  </div>
                  <div className="text-slate-800 dark:text-slate-100 font-medium">{a.summary}</div>
                  {a.payloadPreview && (
                    <pre className="p-2.5 rounded-xl bg-slate-950 text-slate-100 text-[11px] font-mono whitespace-pre-wrap break-all max-h-36 overflow-y-auto">{a.payloadPreview}</pre>
                  )}
                  <div className="flex items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() => void pegasApi.resolveApproval(a.id, 'approved').then(onRefresh)}
                      className="px-3.5 py-1.5 rounded-xl bg-slate-900 dark:bg-indigo-500 text-white font-medium hover:opacity-90"
                    >
                      批准执行
                    </button>
                    <button
                      type="button"
                      onClick={() => void pegasApi.resolveApproval(a.id, 'rejected').then(onRefresh)}
                      className="px-3.5 py-1.5 rounded-xl border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/50 font-medium"
                    >
                      拒绝
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {optimistic.map((m) => (
            <div key={m.id} className="space-y-2">
              <div className="flex justify-end">
                <div className="max-w-[82%] rounded-2xl rounded-br-md px-4 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap bg-slate-900/90 text-white dark:bg-indigo-600/90 shadow-sm space-y-1">
                  <div>{m.text}</div>
                  {m.attachments.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {m.attachments.map((att) => (
                        <span key={att.id} className="px-2 py-0.5 rounded-md bg-white/15 text-[10px] font-mono">📎 {att.originalName}</span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              {m.status === 'sending' ? (
                <div className="flex justify-start">
                  <div className="px-3.5 py-2 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 text-xs text-slate-400 inline-flex items-center gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-pulse" />
                    Pegas 正在路由与思考…
                  </div>
                </div>
              ) : (
                <div className="flex justify-end items-center gap-2 text-[11px] text-rose-600 dark:text-rose-400">
                  <span>发送失败：{m.error}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setOptimistic((prev) => prev.filter((x) => x.id !== m.id));
                      void sendOptimistic(m.text, m.attachments);
                    }}
                    className="underline font-medium"
                  >
                    重试
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDraft(m.text);
                      setOptimistic((prev) => prev.filter((x) => x.id !== m.id));
                    }}
                    className="underline"
                  >
                    放回输入框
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
        mode={mode}
        onModeChange={setMode}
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
