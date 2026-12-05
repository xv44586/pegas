import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PanelLeft, Search } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import { useAllLiveness, useSseConnected } from './api/live-task-store.js';
import { useArchivedTasks } from './hooks/useArchivedTasks.js';
import { readTaskLocation, useTaskLocation } from './hooks/useTaskLocation.js';
import { useUnlistedTask } from './hooks/useUnlistedTask.js';
import { useWorkspaceData } from './hooks/useWorkspaceData.js';
import { DynamicCapsule } from './components/studio/DynamicCapsule.js';
import { buildInboxModel } from './components/studio/inbox-model.js';
import type { PrefSection } from './components/studio/PreferencesModal.js';
import { StudioLeftRail, type CoreView } from './components/studio/StudioLeftRail.js';
import { countTasksByTab } from './components/studio/task-filter.js';
import { useTheme } from './hooks/useTheme.js';
import { ConversationPage } from './pages/ConversationPage.js';
import { cleanTaskTitle } from './components/studio/conversation-feed.js';

const DeskPage = lazy(() => import('./components/DeskPage.js').then((m) => ({ default: m.DeskPage })));
const CommandPaletteModal = lazy(() =>
  import('./components/studio/CommandPaletteModal.js').then((m) => ({ default: m.CommandPaletteModal })),
);
const PreferencesModal = lazy(() =>
  import('./components/studio/PreferencesModal.js').then((m) => ({ default: m.PreferencesModal })),
);
const TaskArchiveModal = lazy(() =>
  import('./components/studio/TaskArchiveModal.js').then((m) => ({ default: m.TaskArchiveModal })),
);
const TaskFocusView = lazy(() =>
  import('./components/studio/TaskFocusView.js').then((m) => ({ default: m.TaskFocusView })),
);
const InboxPage = lazy(() => import('./pages/InboxPage.js').then((m) => ({ default: m.InboxPage })));
const KnowledgePage = lazy(() => import('./pages/KnowledgePage.js').then((m) => ({ default: m.KnowledgePage })));
const TasksPage = lazy(() => import('./pages/TasksPage.js').then((m) => ({ default: m.TasksPage })));

const VIEW_LABELS: Record<CoreView, string> = {
  chat: '对话',
  inbox: '收件箱',
  tasks: '任务',
  desk: '书桌',
  knowledge: '记忆与项目',
};

export const App: React.FC = () => {
  const { location, navigate, openDelivery, closeDelivery, close: closeTaskFocus } = useTaskLocation();
  const { taskId: focusedTaskId } = location;
  const mainRef = useRef<HTMLElement>(null);
  const previousFocus = useRef(focusedTaskId);
  const [railCollapsed, setRailCollapsed] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );
  const [archiveModalTask, setArchiveModalTask] = useState<Task | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [prefsSection, setPrefsSection] = useState<PrefSection>('appearance');

  const theme = useTheme();
  const {
    projects,
    tasks,
    focusedTaskVersion,
    timeline,
    hasMoreTimeline,
    loadingOlderTimeline,
    loadOlderTimeline,
    approvals,
    outboxItems,
    deskCount,
    yesterdaySpendUsd,
    hasApiKey,
    routingV3,
    settingsUnavailable,
    defaultExecutor,
    approvalPolicy,
    executors,
    refresh,
    refreshInbox,
    patchTask,
    handleQuickSetting,
  } = useWorkspaceData(focusedTaskId);
  const view = routingV3 && location.view === 'desk' ? 'chat' : location.view;
  const {
    task: focusedTask, listedTask, detail: focusedDetail, error: focusError, patchArchive, retry: retryFocus,
  } = useUnlistedTask(focusedTaskId, tasks, focusedTaskVersion);
  const tasksForArchive = useMemo(
    () => focusedTask && !listedTask ? [...tasks, focusedTask] : tasks,
    [tasks, focusedTask, listedTask],
  );
  const patchArchiveState = useCallback((task: Task) => {
    if (task.id === focusedTaskId && !listedTask) patchArchive(task);
    else patchTask(task);
  }, [focusedTaskId, listedTask, patchArchive, patchTask]);
  const { archivedTaskIds, toggleArchiveTask, unarchiveTask } = useArchivedTasks(tasksForArchive, refresh, patchArchiveState);
  const sseConnected = useSseConnected();
  const livenessByTask = useAllLiveness();
  const backLabel = location.previous === 'delivery' ? '返回上一次查看'
    : location.previous === 'task' ? '返回上一事项' : `返回${VIEW_LABELS[view]}`;

  useEffect(() => {
    if (previousFocus.current === focusedTaskId) return;
    previousFocus.current = focusedTaskId;
    setArchiveModalTask((task) => task?.id === focusedTaskId ? task : null);
    mainRef.current?.focus({ preventScroll: true });
  }, [focusedTaskId]);

  useEffect(() => {
    if (!focusedTask) return;
    const notebookTitle = document.title;
    document.title = `${cleanTaskTitle(focusedTask.title)} · Pegas`;
    return () => { document.title = notebookTitle; };
  }, [focusedTask?.title]);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const onMq = (ev: MediaQueryListEvent) => {
      if (ev.matches) setRailCollapsed(true);
    };
    mq.addEventListener('change', onMq);
    return () => mq.removeEventListener('change', onMq);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      if (e.key === '\\') {
        e.preventDefault();
        setRailCollapsed((v) => !v);
      } else if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      } else if (e.key === ',') {
        e.preventDefault();
        setPrefsSection('appearance');
        setPrefsOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const openPreferences = useCallback((sec: PrefSection = 'models') => {
    setPrefsSection(sec);
    setPrefsOpen(true);
  }, []);

  const openTaskFocus = useCallback((task: Task) => navigate(task.id), [navigate]);
  const openOtherTaskFocus = useCallback((id: string, snapshot?: Task) => {
    if (readTaskLocation(window).taskId !== focusedTaskId) return;
    if (snapshot?.id === id) patchTask(snapshot);
    navigate(id);
  }, [focusedTaskId, navigate, patchTask]);

  const taskCounts = useMemo(
    () => countTasksByTab(tasks, livenessByTask, archivedTaskIds),
    [tasks, livenessByTask, archivedTaskIds],
  );
  const pendingTaskCount = taskCounts.decide + taskCounts.running;

  const inboxSummary = useMemo(
    () => buildInboxModel({ approvals, tasks, livenessByTask, outboxItems }),
    [approvals, tasks, livenessByTask, outboxItems],
  );

  const selectView = useCallback((next: CoreView) => {
    navigate(null, next);
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      setRailCollapsed(true);
    }
  }, [navigate]);

  if (routingV3 === undefined) return (
    <main className="h-dvh flex flex-col items-center justify-center gap-3 bg-[var(--bg)] text-[var(--ink)]">
      <p role="status">{settingsUnavailable ? '暂时无法读取 Pegas 设置。' : '正在连接 Pegas…'}</p>
      {settingsUnavailable && <button type="button" className="btn-sec px-3 py-1.5" onClick={refresh}>重试连接</button>}
    </main>
  );

  return (
    <div className="h-dvh w-full flex overflow-hidden" style={{ background: 'var(--bg)', color: 'var(--ink)' }}>
      {!railCollapsed && (
        <div
          className="fixed inset-0 z-30 bg-black/25 md:hidden"
          onClick={() => setRailCollapsed(true)}
        />
      )}

      <StudioLeftRail
        view={view}
        focused={Boolean(focusedTaskId)}
        railCollapsed={railCollapsed}
        inboxBadgeCount={inboxSummary.badgeCount}
        inboxHasAction={inboxSummary.actionCount > 0}
        pendingTaskCount={pendingTaskCount}
        tasksHasWarn={taskCounts.decide > 0 || approvals.length > 0}
        deskCount={deskCount}
        routingV3={routingV3}
        resolvedTheme={theme.resolvedTheme}
        onCollapseRail={() => setRailCollapsed(true)}
        onSelectView={selectView}
        onOpenPreferences={openPreferences}
        onToggleTheme={theme.toggleQuick}
      />

      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        <header className="h-14 px-4 sm:px-6 flex items-center justify-between gap-2 shrink-0 relative z-20" style={{ background: 'var(--bg)' }}>
          <div className="flex items-center gap-2 min-w-0">
            {railCollapsed && (
              <button
                type="button"
                onClick={() => setRailCollapsed(false)}
                title="展开侧栏 (⌘\)"
                aria-label="展开侧栏"
                className="p-1.5 rounded-[10px] hover-soft tr-fast shrink-0"
                style={{ color: 'var(--ink-2)' }}
              >
                <PanelLeft size={16} strokeWidth={1.6} />
              </button>
            )}
            <span className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>
              {focusedTaskId ? '事项聚焦' : VIEW_LABELS[view]}
            </span>
          </div>

          <DynamicCapsule
            tasks={tasks}
            approvals={approvals}
            livenessByTask={livenessByTask}
            unreadInboxCount={inboxSummary.unreadCount}
            yesterdaySpendUsd={yesterdaySpendUsd}
            connected={sseConnected}
            onOpenTask={openTaskFocus}
            onOpenBudget={(approvalId) => {
              const target = approvals.find((a) => a.id === approvalId);
              if (target) navigate(target.taskId);
              else selectView('chat');
            }}
            onOpenInbox={() => selectView('inbox')}
            onRefresh={refresh}
          />

          <button
            type="button"
            onClick={() => setCmdOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full btn-sec t-sm shrink-0"
            aria-label="全局检索 (⌘K)"
          >
            <Search size={14} strokeWidth={1.6} style={{ color: 'var(--ink-3)' }} />
            <span className="hidden sm:inline" style={{ color: 'var(--ink-3)' }}>⌘K</span>
          </button>
        </header>

        <main ref={mainRef} tabIndex={-1} className="flex-1 min-h-0 overflow-hidden relative outline-none">
          <div className={!focusedTaskId && view === 'chat' ? 'h-full' : 'hidden h-full'}>
            <ConversationPage
              timeline={timeline}
              hasMoreTimeline={hasMoreTimeline}
              loadingOlderTimeline={loadingOlderTimeline}
              onLoadOlderTimeline={loadOlderTimeline}
              tasks={tasks}
              projects={projects}
              approvals={approvals}
              livenessByTask={livenessByTask}
              archivedTaskIds={archivedTaskIds}
              hasApiKey={hasApiKey}
              routingV3={routingV3}
              defaultExecutor={defaultExecutor}
              executors={executors}
              approvalPolicy={approvalPolicy}
              onOpenTask={openTaskFocus}
              onOpenDelivery={openDelivery}
              onOpenPreferences={() => openPreferences('models')}
              onQuickSetting={handleQuickSetting}
              onRefresh={refresh}
            />
          </div>
          {focusedTaskId && !focusedTask && (
            <div className="flex flex-col items-center justify-center h-full gap-3">
              <p role="status" className="t-sm">
                {focusError === 'missing' ? '找不到这个事项。' : focusError ? '暂时无法加载事项。' : '正在加载事项…'}
              </p>
              <div className="flex gap-2">
                {focusError === 'unavailable' && (
                  <button type="button" className="btn-sec rounded-lg px-3 py-1.5 t-sm" onClick={retryFocus}>重试</button>
                )}
                <button type="button" className="btn-sec rounded-lg px-3 py-1.5 t-sm" onClick={closeTaskFocus}>{backLabel}</button>
              </div>
            </div>
          )}
          <Suspense fallback={null}>
            {focusedTask && (
              <TaskFocusView
                key={focusedTask.id}
                task={focusedTask}
                initialDetail={focusedDetail}
                selectedApprovalId={location.approvalId}
                selectedDelivery={location.deliveryId ? { id: location.deliveryId, onClose: () => {
                  closeDelivery();
                  mainRef.current?.focus({ preventScroll: true });
                } } : undefined}
                projects={projects}
                approvals={approvals}
                archived={archivedTaskIds.has(focusedTask.id)}
                routingV3={routingV3}
                backLabel={backLabel}
                onBack={closeTaskFocus}
                onOpenOtherTask={openOtherTaskFocus}
                onOpenDelivery={openDelivery}
                onOpenArchive={setArchiveModalTask}
                onToggleArchive={toggleArchiveTask}
                onUnarchive={unarchiveTask}
                onRefresh={refresh}
              />
            )}
            {!focusedTaskId && view === 'inbox' && (
              <InboxPage
                approvals={approvals}
                tasks={tasks}
                livenessByTask={livenessByTask}
                outboxItems={outboxItems}
                onOpenTask={(id, deliveryId) => routingV3 && deliveryId ? openDelivery(id, deliveryId) : navigate(id)}
                onRefresh={refresh}
                onRefreshInbox={refreshInbox}
              />
            )}
            {!focusedTaskId && view === 'tasks' && (
              <TasksPage
                tasks={tasks}
                projects={projects}
                livenessByTask={livenessByTask}
                archivedTaskIds={archivedTaskIds}
                onToggleArchive={toggleArchiveTask}
                onOpenTask={openTaskFocus}
                onRefresh={refresh}
              />
            )}
            {!focusedTaskId && view === 'desk' && <DeskPage onPromoted={() => { refresh(); selectView('chat'); }} />}
            {!focusedTaskId && view === 'knowledge' && <KnowledgePage projects={projects} onRefresh={refresh} />}
          </Suspense>
        </main>
      </div>

      <Suspense fallback={null}>
        {archiveModalTask && archiveModalTask.id === focusedTaskId && (
          <TaskArchiveModal
            task={archiveModalTask}
            projects={projects}
            routingV3={routingV3}
            onClose={() => setArchiveModalTask(null)}
            onRefresh={refresh}
          />
        )}
        {cmdOpen && (
          <CommandPaletteModal
            open={cmdOpen}
            tasks={tasks}
            onClose={() => setCmdOpen(false)}
            onOpenTask={openTaskFocus}
            onNavigate={(next) => selectView(next)}
          />
        )}
        {prefsOpen && (
          <PreferencesModal
            open={prefsOpen}
            initialSection={prefsSection}
            themePreference={theme.preference}
            systemTheme={theme.systemTheme}
            onThemeChange={theme.setPreference}
            onClose={() => setPrefsOpen(false)}
            onSettingsSaved={refresh}
          />
        )}
      </Suspense>
    </div>
  );
};
