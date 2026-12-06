import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArchiveRestore, ArrowLeft, BellRing, FileDiff, FolderOpen, Loader2, Maximize2, Minimize2 } from 'lucide-react';
import type { Project, Task, TimelineEvent } from '@pegas/contracts';
import { pegasApi, type PendingApprovalItem, type TaskDetailPayload } from '../../api/client.js';
import { mergeTimelineEvents } from '../../hooks/useWorkspaceData.js';
import { useTaskLiveSlice } from '../../api/live-task-store.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { FocusTurnCard, ResolvedApprovalItem } from './FocusTurnCard.js';
import { CurrentRunResult } from './CurrentRunResult.js';
import { readFocusRunSummary, selectFocusApproval, TaskFocusStatusBanner } from './TaskFocusStatusBanner.js';
import { CumulativeFilesDrawer } from './CumulativeFilesDrawer.js';
import { RightDrawerContextTab, RightDrawerTabBar, type DrawerTab } from './RightDrawerContextTab.js';
import { TaskDeliverySelection, useTaskDelivery } from './TaskDeliverySelection.js';
import { buildTaskTurns, collectCumulativeFiles } from './turn-aggregator.js';
import { WorkerClarificationCard } from './WorkerClarificationCard.js';
import { ApprovalRedirectCard, collectPendingApprovalRedirects } from './ApprovalRedirectCard.js';
import { TaskInstructionComposer } from './TaskInstructionComposer.js';

const FOCUS_HISTORY_PAGE_SIZE = 8;

function mergeTaskDetail(prev: TaskDetailPayload | null, res: TaskDetailPayload, taskId: string): TaskDetailPayload {
  const sameRun = prev?.task.id === taskId && prev.task.activeRunId === res.task.activeRunId;
  const keptSnapshot = res.contextSnapshot ?? (sameRun ? prev.contextSnapshot : undefined);
  const mergedRes = keptSnapshot && !res.contextSnapshot ? { ...res, contextSnapshot: keptSnapshot } : res;
  if (!prev || prev.task.id !== taskId || prev.events.length <= mergedRes.events.length) return mergedRes;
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
    ...mergedRes,
    events: mergeTimelineEvents(prev.events, mergedRes.events),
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
  selectedApprovalId?: string;
  selectedDelivery?: { id: string; onClose: () => void };
  projects: Project[];
  approvals: PendingApprovalItem[];
  archived: boolean;
  routingV3?: boolean;
  onBack: () => void;
  backLabel: string;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onOpenOtherTask: (taskId: string, snapshot?: Task) => void;
  onOpenDelivery: (taskId: string, eventId: string) => void;
  onOpenArchive?: (task: Task) => void;
  onOpenCuaSetup?: () => void;
  onToggleArchive: (taskId: string) => void;
  onUnarchive: (taskId: string) => void;
  onRefresh: () => void;
}

export const TaskFocusView: React.FC<TaskFocusViewProps> = ({
  task, initialDetail, selectedApprovalId, selectedDelivery, projects, approvals, archived, routingV3 = false, onBack, backLabel, expanded = false, onToggleExpand, onOpenOtherTask, onOpenDelivery, onOpenArchive, onOpenCuaSetup, onToggleArchive, onUnarchive, onRefresh,
}) => {
  const [detail, setDetail] = useState<TaskDetailPayload | null>(initialDetail ?? null);
  const [loading, setLoading] = useState(!initialDetail);
  const [detailUnavailable, setDetailUnavailable] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderPageError, setOlderPageError] = useState<string | null>(null);
  const [earliestExpandedTurnId, setEarliestExpandedTurnId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<DrawerTab>(() => (task.status === 'completed' ? 'diff' : 'live'));
  const [snapshotRunKey, setSnapshotRunKey] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const liveSlice = useTaskLiveSlice(task.id);
  const project = projects.find((p) => p.id === task.projectId);
  const otherApprovals = approvals.filter((a) => a.taskId !== task.id);
  const activeDetail = detail?.task.id === task.id ? detail : null;
  const displayedTask = activeDetail && activeDetail.task.updatedAt >= task.updatedAt ? activeDetail.task : task;
  const taskApproval = selectFocusApproval(displayedTask, approvals, routingV3);
  const selection = useTaskDelivery(task.id, selectedDelivery?.id);
  const refreshDetail = useCallback((isCancelled?: () => boolean) =>
    pegasApi.getTaskFocus(task.id)
      .then((res) => {
        if (isCancelled?.()) return;
        setDetailUnavailable(res.task.id !== task.id);
        if (res.task.id !== task.id) return;
        setDetail((prev) => mergeTaskDetail(prev, res, task.id));
        return res;
      })
      .catch(() => { if (!isCancelled?.()) setDetailUnavailable(true); }),
  [task.id]);

  const checkCuaSetup = async (trigger: HTMLButtonElement) => {
    const runId = displayedTask.activeRunId;
    if (!runId) return;
    const latest = await refreshDetail(() => !trigger.isConnected);
    if (latest?.task.activeRunId === runId && latest.cuaSetup?.runId === runId
        && trigger === trigger.ownerDocument.activeElement) onOpenCuaSetup?.();
  };

  useEffect(() => {
    let cancelled = false;
    setLoading((prevLoading) => (detail?.task.id === task.id ? prevLoading : true));
    void refreshDetail(() => cancelled).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [task.id, task.updatedAt, task.status, liveSlice.eventSeq, refreshDetail]);

  const currentRunKey = `${displayedTask.activeRunId ?? 'none'}:${displayedTask.updatedAt}`;
  useEffect(() => {
    if (activeTab !== 'context' || (activeDetail?.contextSnapshot && snapshotRunKey === currentRunKey)) return;
    const ctrl = new AbortController();
    pegasApi.getTaskDetail(task.id, ctrl.signal).then((full) => {
      if (full.task.id !== task.id) return;
      setSnapshotRunKey(currentRunKey);
      setDetail((prev) => mergeTaskDetail(prev, full, task.id));
    }).catch(() => undefined);
    return () => ctrl.abort();
  }, [activeTab, activeDetail?.contextSnapshot, snapshotRunKey, currentRunKey, task.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      e.preventDefault();
      if (drawerOpen) { setDrawerOpen(false); return; }
      if (expanded && onToggleExpand) { onToggleExpand(); return; }
      onBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack, drawerOpen, expanded, onToggleExpand]);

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
    () => buildTaskTurns(displayedTask, activeDetail, liveSlice.activity, liveSlice.tools),
    [displayedTask, activeDetail, liveSlice.activity, liveSlice.tools],
  );
  const approvalHistory = activeDetail?.approvalHistory;
  const notifiedApproval = selectedApprovalId ? approvalHistory?.find((decision) => decision.id === selectedApprovalId) : undefined;
  const notifiedTurn = notifiedApproval && turns.find((turn) => turn.runs.some((run) => run.id === notifiedApproval.runId));
  const turnApprovalHistory = notifiedApproval ? approvalHistory?.filter((decision) => decision !== notifiedApproval) : approvalHistory;
  const cumulativeFiles = useMemo(() => routingV3 ? [] : collectCumulativeFiles(activeDetail?.artifacts ?? []),
    [activeDetail?.artifacts, routingV3]);
  const changesRevision = routingV3 && drawerOpen
    ? JSON.stringify(activeDetail?.artifacts.map(({ id, createdAt }) => [id, createdAt]))
    : undefined;
  const { isRunning, needsAnswer, headline, deliveryId, deliveryLabel, currentTurnIndex } =
    readFocusRunSummary(displayedTask, activeDetail, turns, taskApproval, routingV3);
  const recentStart = Math.max(0, turns.length - FOCUS_HISTORY_PAGE_SIZE);
  const expandedStart = earliestExpandedTurnId ? turns.findIndex((turn) => turn.id === earliestExpandedTurnId) : -1;
  const historyStart = expandedStart >= 0 ? Math.min(recentStart, expandedStart) : recentStart;
  const visibleTurns = routingV3
    ? turns.filter((turn, index) => index >= historyStart || turn.index === currentTurnIndex)
    : turns;
  const hiddenTurnCount = turns.length - visibleTurns.length;
  const pendingQuestion = needsAnswer && activeDetail?.pendingWorkerQuestion?.runId === displayedTask.activeRunId
    ? activeDetail.pendingWorkerQuestion : null;
  const redirects = collectPendingApprovalRedirects(displayedTask, activeDetail?.events);
  const webRedirect = redirects.get('web');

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
                    {onToggleExpand && (
            <button type="button" onClick={onToggleExpand} title={expanded ? '回到分栏 (Esc)' : '展开聚焦占满主区'} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] btn-sec t-xs">
              {expanded ? <Minimize2 size={13} strokeWidth={1.7} /> : <Maximize2 size={13} strokeWidth={1.7} />}
              <span>{expanded ? '回到分栏' : '展开聚焦'}</span>
            </button>
          )}
          <button type="button" onClick={() => setDrawerOpen((v) => !v)} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] btn-sec t-xs" aria-expanded={drawerOpen}>
            <FileDiff size={13} strokeWidth={1.7} />
            <span>累计改动{!routingV3 && ` (${cumulativeFiles.length})`}</span>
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
            title={archived ? '移除归档标记' : '加上归档标记，执行与审批继续'}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] btn-sec t-xs"
          >
            {archived ? <ArchiveRestore size={13} strokeWidth={1.7} /> : <Archive size={13} strokeWidth={1.7} />}
            <span>{archived ? '恢复' : '归档'}</span>
          </button>
        </div>
      </div>
            <RightDrawerTabBar active={activeTab} diffCount={cumulativeFiles.length} onChange={setActiveTab} />
      {drawerOpen && <CumulativeFilesDrawer files={cumulativeFiles} taskId={routingV3 ? task.id : undefined}
        revision={changesRevision} onClose={() => setDrawerOpen(false)} />}
      <div className="flex-1 overflow-y-auto clean-scroll px-4 sm:px-6 py-5">
        {activeTab === 'context' ? (
          <div className="max-w-[740px] mx-auto"><RightDrawerContextTab task={displayedTask} project={project} detail={activeDetail} /></div>
        ) : activeTab === 'diff' ? (
          <div className="max-w-[740px] mx-auto space-y-4">
            <TaskFocusStatusBanner task={displayedTask} acceptanceRunId={activeDetail?.acceptanceRunId} turnCount={turns.length} currentTurnIndex={currentTurnIndex}
              headline={headline} archived={archived} isRunning={isRunning} recovery={activeDetail ?? undefined}
              onRevise={routingV3 ? () => { setActiveTab('live'); textareaRef.current?.focus(); } : undefined}
              onOpenCuaSetup={onOpenCuaSetup ? checkCuaSetup : undefined} taskApproval={taskApproval} onRefresh={() => { void refreshDetail(); onRefresh(); }} />
            {selectedDelivery && <TaskDeliverySelection key={selectedDelivery.id} selection={selection} detail={activeDetail} activeRunId={displayedTask.activeRunId} turns={turns} onClose={selectedDelivery.onClose} />}
            <CumulativeFilesDrawer files={cumulativeFiles} taskId={routingV3 ? task.id : undefined} revision={changesRevision} onClose={() => setActiveTab('live')} />
          </div>
        ) : (
        <div className="max-w-[740px] mx-auto space-y-6">
          <TaskFocusStatusBanner
            task={displayedTask}
            acceptanceRunId={activeDetail?.acceptanceRunId}
            turnCount={turns.length} currentTurnIndex={currentTurnIndex}
            headline={headline}
            archived={archived}
            isRunning={isRunning}
            recovery={activeDetail ?? undefined}
            onRevise={routingV3 ? () => textareaRef.current?.focus() : undefined}
            onOpenCuaSetup={onOpenCuaSetup ? checkCuaSetup : undefined}
            taskApproval={taskApproval}
            approvalRedirect={webRedirect && <ApprovalRedirectCard key={webRedirect.id} event={webRedirect}
              task={displayedTask} onRefresh={() => { void refreshDetail(); onRefresh(); }} />}
            onRefresh={() => { void refreshDetail(); onRefresh(); }}
          />
          {[...redirects.values()].filter((event) => event.sourceChannel !== 'web').map((event) =>
            <ApprovalRedirectCard key={event.id} event={event} task={displayedTask} onRefresh={() => { void refreshDetail(); onRefresh(); }} />)}
          {pendingQuestion && <WorkerClarificationCard key={pendingQuestion.id} event={pendingQuestion} task={displayedTask}
            onRefresh={() => { void refreshDetail(); onRefresh(); }} />}
          {routingV3 && <CurrentRunResult key={displayedTask.activeRunId} detail={activeDetail} runId={displayedTask.activeRunId} headline={headline} deliveryLabel={deliveryLabel}
            onOpenDelivery={deliveryId && selectedDelivery?.id !== deliveryId
              ? () => onOpenDelivery(task.id, deliveryId) : undefined} />}
          {notifiedApproval && (
            <section className="space-y-1.5 rounded-lg border border-[var(--border)] px-3.5 py-2.5 text-[var(--ink-2)]">
              <h2 className="t-xs font-medium">
                {notifiedTurn ? `原通知 · 第 ${notifiedTurn.index} 轮审批` : '原通知审批'}
              </h2>
              <ul aria-label="原审批决定">
                <ResolvedApprovalItem decision={notifiedApproval} />
              </ul>
            </section>
          )}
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
              {(hiddenTurnCount > 0 || (routingV3 && earliestExpandedTurnId)) && (
                <div className="flex justify-center">
                  <button type="button" aria-disabled={hiddenTurnCount === 0}
                    onClick={() => {
                      if (hiddenTurnCount > 0) {
                        setEarliestExpandedTurnId(turns[Math.max(0, historyStart - FOCUS_HISTORY_PAGE_SIZE)]!.id);
                      }
                    }}
                    className="px-3.5 py-1.5 rounded-full btn-sec t-xs font-medium aria-disabled:opacity-50">
                    {hiddenTurnCount > 0 ? `查看更早轮次（${hiddenTurnCount}）` : '已显示全部轮次'}
                  </button>
                </div>
              )}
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
              {visibleTurns.map((turn) => (
                <FocusTurnCard
                  key={turn.id}
                  taskId={task.id}
                  turn={turn}
                  approvalHistory={turnApprovalHistory}
                  displayedResultRunId={selection.delivery?.runId}
                  activeRunId={routingV3 ? displayedTask.activeRunId : undefined}
                  collapseRunningProcess={routingV3}
                  liveDelta={resolveTurnLiveDelta(
                    turn, displayedTask.activeRunId, liveSlice.liveDelta, liveSlice.liveDeltaRunId,
                  )}
                />
              ))}
            </div>
          )}
        </div>
        )}
      </div>

      <TaskInstructionComposer
        task={displayedTask}
        events={activeDetail?.events}
        routingV3={routingV3}
        archived={archived}
        running={isRunning}
        hasApproval={Boolean(taskApproval)}
        hidden={needsAnswer}
        textareaRef={textareaRef}
        onOpenTask={onOpenOtherTask}
        onUnarchive={onUnarchive}
        onRefresh={() => { void refreshDetail(); onRefresh(); }}
      />
    </div>
  );
};
