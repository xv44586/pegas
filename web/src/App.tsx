import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { PanelLeft, Search } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import { useAllLiveness, useSseConnected } from './api/live-task-store.js';
import { useArchivedTasks } from './hooks/useArchivedTasks.js';
import { useWorkspaceData } from './hooks/useWorkspaceData.js';
import { DynamicCapsule } from './components/studio/DynamicCapsule.js';
import { buildInboxModel } from './components/studio/inbox-model.js';
import type { PrefSection } from './components/studio/PreferencesModal.js';
import { StudioLeftRail, type CoreView } from './components/studio/StudioLeftRail.js';
import { countTasksByTab } from './components/studio/task-filter.js';
import { useTheme } from './hooks/useTheme.js';
import { ConversationPage } from './pages/ConversationPage.js';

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
  const [view, setView] = useState<CoreView>('chat');
  const [railCollapsed, setRailCollapsed] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [archiveModalTask, setArchiveModalTask] = useState<Task | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [prefsSection, setPrefsSection] = useState<PrefSection>('appearance');

  const theme = useTheme();
  const {
    projects,
    tasks,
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
    defaultExecutor,
    approvalPolicy,
    executors,
    refresh,
    refreshInbox,
    patchTask,
    handleQuickSetting,
  } = useWorkspaceData();
  const { archivedTaskIds, toggleArchiveTask, unarchiveTask } = useArchivedTasks(tasks, refresh, patchTask);
  const sseConnected = useSseConnected();
  const livenessByTask = useAllLiveness();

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

  const openTaskFocus = useCallback((task: Task) => setFocusedTaskId(task.id), []);
  const closeTaskFocus = useCallback(() => setFocusedTaskId(null), []);
  const openOtherTaskFocus = useCallback((id: string, snapshot?: Task) => {
    if (snapshot?.id === id) patchTask(snapshot);
    setFocusedTaskId(id);
  }, [patchTask]);

  const focusedTask = useMemo(
    () => (focusedTaskId ? tasks.find((t) => t.id === focusedTaskId) ?? null : null),
    [focusedTaskId, tasks],
  );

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
    setFocusedTaskId(null);
    setView(next);
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      setRailCollapsed(true);
    }
  }, []);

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
        focused={Boolean(focusedTask)}
        railCollapsed={railCollapsed}
        inboxBadgeCount={inboxSummary.badgeCount}
        inboxHasAction={inboxSummary.actionCount > 0}
        pendingTaskCount={pendingTaskCount}
        tasksHasWarn={taskCounts.decide > 0 || approvals.length > 0}
        deskCount={deskCount}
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
              {focusedTask ? '事项聚焦' : VIEW_LABELS[view]}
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
              if (target) setFocusedTaskId(target.taskId);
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

        <main className="flex-1 min-h-0 overflow-hidden relative">
          <div className={!focusedTask && view === 'chat' ? 'h-full' : 'hidden h-full'}>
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
              onOpenPreferences={() => openPreferences('models')}
              onQuickSetting={handleQuickSetting}
              onRefresh={refresh}
            />
          </div>
          <Suspense fallback={null}>
            {focusedTask && (
              <TaskFocusView
                key={focusedTask.id}
                task={focusedTask}
                projects={projects}
                approvals={approvals}
                archived={archivedTaskIds.has(focusedTask.id)}
                routingV3={routingV3}
                onBack={closeTaskFocus}
                onOpenOtherTask={openOtherTaskFocus}
                onOpenArchive={setArchiveModalTask}
                onToggleArchive={toggleArchiveTask}
                onUnarchive={unarchiveTask}
                onRefresh={refresh}
              />
            )}
            {!focusedTask && view === 'inbox' && (
              <InboxPage
                approvals={approvals}
                tasks={tasks}
                livenessByTask={livenessByTask}
                outboxItems={outboxItems}
                onOpenTask={openTaskFocus}
                onRefresh={refresh}
                onRefreshInbox={refreshInbox}
              />
            )}
            {!focusedTask && view === 'tasks' && (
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
            {!focusedTask && view === 'desk' && <DeskPage onPromoted={() => { refresh(); selectView('chat'); }} />}
            {!focusedTask && view === 'knowledge' && <KnowledgePage projects={projects} onRefresh={refresh} />}
          </Suspense>
        </main>
      </div>

      <Suspense fallback={null}>
        {archiveModalTask && (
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
