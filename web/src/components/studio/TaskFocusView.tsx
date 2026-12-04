import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArchiveRestore, ArrowLeft, ArrowUp, BellRing, FileDiff, FolderOpen, Loader2 } from 'lucide-react';
import type { Project, Task, TimelineEvent } from '@pegas/contracts';
import { ApiError, pegasApi, type PendingApprovalItem, type TaskDetailPayload } from '../../api/client.js';
import { mergeTimelineEvents } from '../../hooks/useWorkspaceData.js';
import { useTaskLiveSlice } from '../../api/live-task-store.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { FocusTurnCard } from './FocusTurnCard.js';
import { CurrentRunResult } from './CurrentRunResult.js';
import { CumulativeFilesDrawer, selectFocusApproval, TaskFocusStatusBanner } from './TaskFocusStatusBanner.js';
import { TaskDeliverySelection, useTaskDelivery } from './TaskDeliverySelection.js';
import { buildTaskTurns, collectCumulativeFiles } from './turn-aggregator.js';
import { WorkerClarificationCard } from './WorkerClarificationCard.js';
import { ApprovalRedirectCard, collectPendingApprovalRedirects } from './ApprovalRedirectCard.js';

function mergeTaskDetail(prev: TaskDetailPayload | null, res: TaskDetailPayload, taskId: string): TaskDetailPayload {
  if (!prev || prev.task.id !== taskId || prev.events.length <= res.events.length) return res;
  const prevNewest = prev.events[prev.events.length - 1];
  const resOldestAt = res.oldestEventAt ?? res.events[0]?.createdAt ?? null;
  const resOldestId = res.oldestEventId ?? res.events[0]?.id ?? null;
  const overlaps =
    !res.hasMoreEvents || !prevNewest || !resOldestAt
    || prevNewest.createdAt > resOldestAt
    || (prevNewest.createdAt === resOldestAt && (!resOldestId || prevNewest.id >= resOldestId))
    || res.events.some((ev) => prev.events.some((p) => p.id === ev.id));
  if (!overlaps) return res;
  const keepOlderCursor = Boolean(
    prev.oldestEventAt && res.oldestEventAt
    && (prev.oldestEventAt < res.oldestEventAt
      || (prev.oldestEventAt === res.oldestEventAt && (prev.oldestEventId ?? '') < (res.oldestEventId ?? ''))),
  );
  return {
    ...res,
    events: mergeTimelineEvents(prev.events, res.events),
    hasMoreEvents: keepOlderCursor ? prev.hasMoreEvents : res.hasMoreEvents,
    oldestEventAt: keepOlderCursor ? prev.oldestEventAt : res.oldestEventAt,
    oldestEventId: keepOlderCursor ? prev.oldestEventId : res.oldestEventId,
  };
}

export function mergeOlderTaskEvents(
  detail: TaskDetailPayload | null,
  cursor: { taskId: string; at: string; id: string },
  page: Awaited<ReturnType<typeof pegasApi.listTaskEvents>>,
): TaskDetailPayload | null {
  if (detail?.task.id !== cursor.taskId
    || detail.oldestEventAt !== cursor.at || detail.oldestEventId !== cursor.id) return detail;
  return {
    ...detail,
    events: mergeTimelineEvents(detail.events, page.events),
    hasMoreEvents: page.hasMore,
    oldestEventAt: page.oldestAt,
    oldestEventId: page.oldestId,
  };
}

export function resolveTurnLiveDelta(
  turn: { runs: Array<{ id: string }> },
  activeRunId: string | null | undefined,
  delta: string,
  deltaRunId?: string,
): string | undefined {
  const owner = deltaRunId ?? activeRunId;
  if (!delta || !owner || (activeRunId && owner !== activeRunId)) return undefined;
  return turn.runs.some((run) => run.id === owner) ? delta : undefined;
}

export interface TaskFocusViewProps {
  task: Task;
  initialDetail?: TaskDetailPayload;
  selectedDelivery?: { id: string; onClose: () => void };
  projects: Project[];
  approvals: PendingApprovalItem[];
  archived: boolean;
  routingV3?: boolean;
  onBack: () => void;
  backLabel: string;
  onOpenOtherTask: (taskId: string, snapshot?: Task) => void;
  onOpenArchive?: (task: Task) => void;
  onToggleArchive: (taskId: string) => void;
  onUnarchive: (taskId: string) => void;
  onRefresh: () => void;
}

export const TaskFocusView: React.FC<TaskFocusViewProps> = ({
  task, initialDetail, selectedDelivery, projects, approvals, archived, routingV3 = false, onBack, backLabel, onOpenOtherTask, onOpenArchive, onToggleArchive, onUnarchive, onRefresh,
}) => {
  const [detail, setDetail] = useState<TaskDetailPayload | null>(initialDetail ?? null);
  const [loading, setLoading] = useState(!initialDetail);
  const [detailUnavailable, setDetailUnavailable] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderPageError, setOlderPageError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [steerMode, setSteerMode] = useState<'append' | 'steer' | 'supersede'>(routingV3 ? 'steer' : 'append');
  const [sending, setSending] = useState(false);
  const [sendFeedback, setSendFeedback] = useState<string | null>(null);
  const [feedbackOrigin, setFeedbackOrigin] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingRequest = useRef<{ payload: string; id: string; expectedRunId: string | null } | null>(null);

  const liveSlice = useTaskLiveSlice(task.id);
  const project = projects.find((p) => p.id === task.projectId);
  const otherApprovals = approvals.filter((a) => a.taskId !== task.id);
  const activeDetail = detail?.task.id === task.id ? detail : null;
  const displayedTask = activeDetail && activeDetail.task.updatedAt >= task.updatedAt ? activeDetail.task : task;
  const taskApproval = selectFocusApproval(displayedTask, approvals, routingV3);
  const isRunning = displayedTask.status === 'running' || displayedTask.status === 'queued';
  const selection = useTaskDelivery(task.id, selectedDelivery?.id);
  const refreshDetail = useCallback((isCancelled?: () => boolean) =>
    pegasApi.getTaskDetail(task.id)
      .then((res) => {
        if (isCancelled?.()) return;
        setDetailUnavailable(res.task.id !== task.id);
        if (res.task.id === task.id) setDetail((prev) => mergeTaskDetail(prev, res, task.id));
      })
      .catch(() => { if (!isCancelled?.()) setDetailUnavailable(true); }),
  [task.id]);

  useEffect(() => {
    let cancelled = false;
    setLoading((prevLoading) => (detail?.task.id === task.id ? prevLoading : true));
    void refreshDetail(() => cancelled).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [task.id, task.updatedAt, task.status, liveSlice.eventSeq, refreshDetail]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT') return;
      e.preventDefault();
      if (drawerOpen) { setDrawerOpen(false); return; }
      onBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack, drawerOpen]);

  const handleLoadOlderEvents = async () => {
    if (loadingOlder || !activeDetail?.hasMoreEvents || !activeDetail.oldestEventAt || !activeDetail.oldestEventId) return;
    const cursor = { taskId: task.id, at: activeDetail.oldestEventAt, id: activeDetail.oldestEventId };
    setLoadingOlder(true);
    setOlderPageError(null);
    try {
      const page = await pegasApi.listTaskEvents(cursor.taskId, { limit: 100, before: cursor.at, beforeId: cursor.id });
      setDetail((prev) => mergeOlderTaskEvents(prev, cursor, page));
    } catch {
      setOlderPageError(cursor.taskId);
    } finally {
      setLoadingOlder(false);
    }
  };

  const turns = useMemo(
    () => buildTaskTurns(task, activeDetail, liveSlice.activity, liveSlice.tools),
    [task, activeDetail, liveSlice.activity, liveSlice.tools],
  );
  const cumulativeFiles = useMemo(() => collectCumulativeFiles(activeDetail?.artifacts ?? []), [activeDetail?.artifacts]);
  const activeTurn = turns.find((turn) => turn.runs.some((run) => run.id === displayedTask.activeRunId));
  const statusTurn = activeTurn ?? (routingV3 || isRunning ? null : turns[turns.length - 1]);
  const needsAnswer = displayedTask.status === 'clarifying';
  const pendingQuestion = needsAnswer && activeDetail?.pendingWorkerQuestion?.runId === displayedTask.activeRunId
    ? activeDetail.pendingWorkerQuestion : null;
  const activeDirection = activeTurn?.followUpMessages.findLast((message) => message.status === 'redirected');
  const progress = activeTurn?.activity.findLast((entry) => entry.kind === 'note' && entry.runId === displayedTask.activeRunId);
  const statusHeadline = (needsAnswer ? '答复后从当前工作区继续。' : taskApproval?.summary) || statusTurn?.errorMessage || statusTurn?.summary
    || (isRunning && progress?.kind === 'note' ? progress.text : null)
    || activeDirection?.content || task.clarifiedGoal || task.intent;
  const redirects = collectPendingApprovalRedirects(displayedTask, activeDetail?.events);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setSendFeedback(null);
    setFeedbackOrigin(null);
    try {
      if (routingV3) {
        const payload = JSON.stringify([task.id, text, steerMode]);
        if (pendingRequest.current?.payload !== payload) {
          pendingRequest.current = { payload, id: crypto.randomUUID(), expectedRunId: displayedTask.activeRunId };
        }
        const res = await pegasApi.sendMessage(text, 'auto', [], {
          taskId: task.id, clientMessageId: pendingRequest.current.id, deliveryIntent: steerMode, expectedRunId: pendingRequest.current.expectedRunId,
        });
        const feedback = res.deliveryState === 'dispatching' ? '正在投递插话。'
          : res.queued ? '已排队。' : res.steerApplied ? '本轮已应用插话。' : res.steerAccepted ? '本轮已接收插话。' : null;
        setSendFeedback(res.reply ?? feedback);
        setFeedbackOrigin(res.approvalRedirectId ?? res.originEventId ?? null);
        if (res.task && res.task.id !== task.id) onOpenOtherTask(res.task.id, res.task);
        else if (archived) onUnarchive(task.id);
        pendingRequest.current = null;
        setDraft('');
      } else if (isRunning) {
        const res = await pegasApi.steerTask(task.id, text, steerMode, displayedTask.activeRunId);
        if (archived) onUnarchive(task.id);
        setSendFeedback(
          steerMode === 'supersede'
            ? '已中止当前轮并启动新轮。'
            : res.steered ? '已实时插话补充到当前执行。' : '已排队，将在本轮结束后自动接续。',
        );
        setDraft('');
      } else {
        const res = await pegasApi.sendMessage(text, 'auto', [], { taskId: task.id });
        if (res.continued === false && res.reply) setSendFeedback(res.reply);
        else {
          if (res.task && res.task.id !== task.id) onOpenOtherTask(res.task.id, res.task);
          else if (archived) onUnarchive(task.id);
          setDraft('');
        }
      }
      void refreshDetail();
      onRefresh();
    } catch (err) {
      if (err instanceof ApiError && ['route_target_changed', 'run_changed'].includes(err.code ?? '')) pendingRequest.current = null;
      setSendFeedback(err instanceof Error ? err.message : '发送失败，请重试。');
      onRefresh();
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="h-full flex flex-col min-h-0" style={{ background: 'var(--bg)' }}>
      <div
        className="shrink-0 px-4 sm:px-6 py-2.5 border-b flex items-center justify-between gap-2 flex-wrap"
        style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <button type="button" onClick={onBack} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] btn-sec t-sm shrink-0" title={`${backLabel} (Esc)`}>
            <ArrowLeft size={14} strokeWidth={1.8} />
            <span>{backLabel}</span>
          </button>
          <span style={{ color: 'var(--ink-3)' }}>/</span>
          <h1 className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>{cleanTaskTitle(task.title)}</h1>
          {project && (
            <span className="hidden sm:inline-flex px-2 py-0.5 rounded-full t-xs shrink-0" style={{ background: 'var(--bg-soft)', color: 'var(--ink-2)' }}>
              {project.name}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {otherApprovals.length > 0 && (
            <button
              type="button"
              onClick={() => onOpenOtherTask(otherApprovals[0]!.taskId)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full t-xs font-medium tr-fast"
              style={{ background: 'var(--warn-soft)', color: 'var(--warn)', border: '1px solid var(--warn-line)' }}
            >
              <BellRing size={12} strokeWidth={2} />
              <span>另有 {otherApprovals.length} 项待拍板</span>
            </button>
          )}
          <button type="button" onClick={() => setDrawerOpen((v) => !v)} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] btn-sec t-xs" aria-expanded={drawerOpen}>
            <FileDiff size={13} strokeWidth={1.7} />
            <span>累计改动 ({cumulativeFiles.length})</span>
          </button>
          {onOpenArchive && (
            <button type="button" onClick={() => onOpenArchive(task)} title="查看冻结上下文、审计日志、Run 谱系与项目产物登记" className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] btn-sec t-xs">
              <FolderOpen size={13} strokeWidth={1.7} />
              <span>完整档案</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => onToggleArchive(task.id)}
            title={archived ? '恢复到主输入框上方活跃栏' : '归档：仅从活跃栏收起，不影响执行和待拍板提醒'}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] btn-sec t-xs"
          >
            {archived ? <ArchiveRestore size={13} strokeWidth={1.7} /> : <Archive size={13} strokeWidth={1.7} />}
            <span>{archived ? '恢复活跃' : '归档'}</span>
          </button>
        </div>
      </div>
      {drawerOpen && <CumulativeFilesDrawer files={cumulativeFiles} onClose={() => setDrawerOpen(false)} />}
      <div className="flex-1 overflow-y-auto clean-scroll px-4 sm:px-6 py-5">
        <div className="max-w-[740px] mx-auto space-y-6">
          <TaskFocusStatusBanner
            task={displayedTask}
            acceptanceRunId={activeDetail?.acceptanceRunId}
            turnCount={turns.length}
            headline={statusHeadline}
            archived={archived}
            isRunning={isRunning}
            retryRunId={activeDetail?.retryRunId}
            onRevise={routingV3 ? () => textareaRef.current?.focus() : undefined}
            taskApproval={taskApproval}
            onRefresh={() => { void refreshDetail(); onRefresh(); }}
          />
          {pendingQuestion && <WorkerClarificationCard key={pendingQuestion.id} event={pendingQuestion} task={displayedTask}
            onRefresh={() => { void refreshDetail(); onRefresh(); }} />}
          {[...redirects.values()].map((event) => <ApprovalRedirectCard key={event.id} event={event} task={displayedTask}
            onRefresh={() => { void refreshDetail(); onRefresh(); }} />)}
          {routingV3 && <CurrentRunResult key={displayedTask.activeRunId} detail={activeDetail} runId={displayedTask.activeRunId} headline={statusHeadline} />}
          {selectedDelivery && <TaskDeliverySelection key={selectedDelivery.id} selection={selection}
            detail={activeDetail} activeRunId={displayedTask.activeRunId} turns={turns} onClose={selectedDelivery.onClose} />}
          {loading && !activeDetail ? (
            <div className="py-10 flex items-center justify-center gap-2 t-sm" style={{ color: 'var(--ink-3)' }}>
              <Loader2 size={15} className="animate-spin" />
              <span>加载事项线程…</span>
            </div>
          ) : !activeDetail && detailUnavailable ? (
            <div className="py-10 flex items-center justify-center gap-2 t-sm">
              <span role="status">暂时无法加载事项线程。</span>
              <button type="button" className="btn-sec rounded-lg px-3 py-1.5" onClick={() => {
                setLoading(true);
                void refreshDetail().finally(() => setLoading(false));
              }}>重试</button>
            </div>
          ) : (
            <div className="space-y-8 pb-4">
              {activeDetail?.hasMoreEvents && (
                <div className="flex justify-center">
                  <button type="button" disabled={loadingOlder} onClick={() => void handleLoadOlderEvents()} className="px-3.5 py-1.5 rounded-full btn-sec t-xs font-medium disabled:opacity-50">
                    {loadingOlder ? '正在加载更早轮次指令…' : '加载更早轮次指令'}
                  </button>
                </div>
              )}
              {olderPageError === task.id && (
                <p role="status" className="text-center t-xs" style={{ color: 'var(--ink-3)' }}>加载失败，请重试。</p>
              )}
              {turns.map((turn) => (
                <FocusTurnCard
                  key={turn.id}
                  turn={turn}
                  approvalHistory={activeDetail?.approvalHistory}
                  displayedResultRunId={selection.delivery?.runId}
                  activeRunId={routingV3 ? displayedTask.activeRunId : undefined}
                  liveDelta={resolveTurnLiveDelta(
                    turn, task.activeRunId, liveSlice.liveDelta, liveSlice.liveDeltaRunId,
                  )}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {!needsAnswer && <div className="shrink-0 px-4 sm:px-6 pb-4 pt-2 border-t" style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}>
        <div className="max-w-[740px] mx-auto space-y-2">
          {isRunning && (
            <div className="flex items-center gap-1.5 flex-wrap t-xs">
              <span style={{ color: 'var(--ink-3)' }}>跟进方式：</span>
              {([['append', '本轮完接续'], ['steer', '实时插话'], ['supersede', '中止并重跑']] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setSteerMode(mode)}
                  className="px-2.5 py-1 rounded-full tr-fast font-medium"
                  style={steerMode === mode ? { background: 'var(--brand-soft)', color: 'var(--brand)' } : { background: 'var(--bg-soft)', color: 'var(--ink-2)' }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {sendFeedback && !activeDetail?.events.some((event) => event.id === feedbackOrigin && (event.metadata.followUpMode || event.metadata.approvalRedirect)) && (
            <div className="t-xs px-1" style={{ color: 'var(--brand)' }}>{sendFeedback}</div>
          )}
          <div className="rounded-[18px] border px-3.5 py-2.5 flex items-end gap-2" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              aria-label={displayedTask.mergedAt ? '后续事项的执行要求' : '事项指令'}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={
                taskApproval
                  ? routingV3 && displayedTask.status === 'waiting_approval' ? '输入新指令，确认后按新方向继续…' : '请先处理当前待决定事项…'
                  : isRunning ? '补充说明或排队下一轮指令…'
                    : displayedTask.mergedAt ? '输入后续事项的执行要求…' : `继续推进「${cleanTaskTitle(task.title)}」…`
              }
              className="flex-1 resize-none bg-transparent outline-none t-body max-h-36 clean-scroll"
              style={{ color: 'var(--ink)' }}
            />
            <button
              type="button"
              disabled={sending || !draft.trim()}
              onClick={() => void handleSend()}
              aria-label="发送"
              className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 tr-fast disabled:opacity-40"
              style={{ background: 'var(--brand)', color: '#FFFFFF' }}
            >
              {sending ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={15} strokeWidth={2.2} />}
            </button>
          </div>
        </div>
      </div>}
    </div>
  );
};
