import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { deriveTaskUiState, type Project, type Task, type TimelineEvent } from '@pegas/contracts';
import { pegasApi, type PendingApprovalItem, type TaskDetailPayload } from '../../api/client.js';
import { mergeTimelineEvents } from '../../hooks/useWorkspaceData.js';
import { useTaskLiveSlice } from '../../api/live-task-store.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { FocusTurnCard, ResolvedApprovalItem } from './FocusTurnCard.js';
import { CurrentRunResult } from './CurrentRunResult.js';
import { TaskFocusHeader } from './TaskFocusHeader.js';
import { readFocusRunSummary, selectFocusApproval, TaskFocusStatusBanner } from './TaskFocusStatusBanner.js';
import { CumulativeFilesDrawer } from './CumulativeFilesDrawer.js';
import { EmergencyContext } from '../../hooks/useEmergencyStatus.js';
import { TaskSessionContext } from './TaskSessionContext.js';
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
  const [contextOpen, setContextOpen] = useState(false);
  const emergency = useContext(EmergencyContext);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const prevActiveRunIdRef = useRef<string | null | undefined>(task.activeRunId);
  const prevTurnCountRef = useRef<number>(0);

  const liveSlice = useTaskLiveSlice(task.id);
  const project = projects.find((p) => p.id === task.projectId);
  const otherApprovals = approvals.filter((a) => a.taskId !== task.id);
  const activeDetail = detail?.task.id === task.id ? detail : null;
  const displayedTask = activeDetail && activeDetail.task.updatedAt >= task.updatedAt ? activeDetail.task : task;
  const projection = deriveTaskUiState(displayedTask, { liveness: liveSlice.liveness, emergency });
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

  useEffect(() => {
    const prevRunId = prevActiveRunIdRef.current;
    const nextRunId = displayedTask.activeRunId;
    prevActiveRunIdRef.current = nextRunId;
    if (prevRunId && nextRunId && prevRunId !== nextRunId && selectedDelivery) {
      selectedDelivery.onClose();
    }
  }, [displayedTask.activeRunId, selectedDelivery]);

  useEffect(() => {
    const grew = turns.length > prevTurnCountRef.current;
    prevTurnCountRef.current = turns.length;
    if (contextOpen || selectedDelivery || !grew) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, contextOpen, selectedDelivery]);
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
      <TaskFocusHeader
        task={displayedTask}
        projection={projection}
        hasChanges={Boolean(activeDetail?.artifacts.some(a => a.kind === 'diff') || cumulativeFiles.length)}
        project={project}
        archived={archived}
        routingV3={routingV3}
        expanded={expanded}
        drawerOpen={drawerOpen}
        cumulativeFileCount={cumulativeFiles.length}
        otherApprovals={otherApprovals}
        onJumpToPending={projection.state === 'blocked' ? () => {
          const pending = scrollRef.current?.querySelector<HTMLElement>('[data-focus-pending]');
          pending?.focus({ preventScroll: true });
          pending?.scrollIntoView({ block: 'start' });
        } : undefined}
        backLabel={backLabel}
        onBack={onBack}
        onToggleExpand={onToggleExpand}
        onToggleDrawer={() => setDrawerOpen((v) => !v)}
        onOpenOtherTask={onOpenOtherTask}
        onOpenArchive={onOpenArchive}
        onToggleArchive={onToggleArchive}
      />
      {drawerOpen && <CumulativeFilesDrawer files={cumulativeFiles} taskId={routingV3 ? task.id : undefined}
        revision={changesRevision} onClose={() => setDrawerOpen(false)} />}
      <div ref={scrollRef} className="flex-1 overflow-y-auto clean-scroll px-4 sm:px-6 py-5">
        <div className="max-w-[740px] mx-auto space-y-6">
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
          <div data-focus-pending tabIndex={-1}>
          <TaskFocusStatusBanner
            task={displayedTask}
            projection={projection}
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
          </div>
          {[...redirects.values()].filter((event) => event.sourceChannel !== 'web').map((event) =>
            <ApprovalRedirectCard key={event.id} event={event} task={displayedTask} onRefresh={() => { void refreshDetail(); onRefresh(); }} />)}
          {pendingQuestion && <WorkerClarificationCard key={pendingQuestion.id} event={pendingQuestion} task={displayedTask}
            onRefresh={() => { void refreshDetail(); onRefresh(); }} />}
        </div>
      </div>

      <TaskSessionContext key={displayedTask.activeRunId} task={displayedTask} project={project} open={contextOpen} onToggle={setContextOpen} />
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
