import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, BookOpen, CheckSquare, Inbox, MessageSquare, Moon, PanelLeft, RefreshCw, Search, Settings, Sun } from 'lucide-react';
import { PEGAS_VERSION, type Task } from '@pegas/contracts';
import { useAllLiveness, useSseConnected } from './api/live-task-store.js';
import { useArchivedTasks } from './hooks/useArchivedTasks.js';
import { useWorkspaceData } from './hooks/useWorkspaceData.js';
import { DeskPage } from './components/DeskPage.js';
import { CommandPaletteModal } from './components/studio/CommandPaletteModal.js';
import { DynamicCapsule } from './components/studio/DynamicCapsule.js';
import { buildInboxModel } from './components/studio/inbox-model.js';
import { countTasksByTab } from './components/studio/task-filter.js';
import { PreferencesModal, type PrefSection } from './components/studio/PreferencesModal.js';
import { TaskFocusView } from './components/studio/TaskFocusView.js';
import { useTheme } from './hooks/useTheme.js';
import { ConversationPage } from './pages/ConversationPage.js';
import { InboxPage } from './pages/InboxPage.js';
import { KnowledgePage } from './pages/KnowledgePage.js';
import { TasksPage } from './pages/TasksPage.js';

type CoreView = 'chat' | 'inbox' | 'tasks' | 'desk' | 'knowledge';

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
  const { archivedTaskIds, toggleArchiveTask, unarchiveTask } = useArchivedTasks();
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
    defaultExecutor,
    approvalPolicy,
    executors,
    refresh,
    refreshInbox,
    handleQuickSetting,
  } = useWorkspaceData();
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

  // Global keyboard shortcuts: Cmd+\ (Zen rail toggle), Cmd+K (Command Palette), Cmd+, (Preferences)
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

  const openPreferences = (sec: PrefSection = 'models') => {
    setPrefsSection(sec);
    setPrefsOpen(true);
  };

  const openTaskFocus = useCallback((task: Task) => {
    setFocusedTaskId(task.id);
  }, []);
  const closeTaskFocus = useCallback(() => setFocusedTaskId(null), []);
  const openOtherTaskFocus = useCallback((id: string) => setFocusedTaskId(id), []);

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

  const selectView = (next: CoreView) => {
    setFocusedTaskId(null);
    setView(next);
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      setRailCollapsed(true);
    }
  };

  return (
    <div className="h-dvh w-full flex overflow-hidden" style={{ background: 'var(--bg)', color: 'var(--ink)' }}>
      {/* Mobile Drawer Backdrop */}
      {!railCollapsed && (
        <div
          className="fixed inset-0 z-30 bg-black/25 md:hidden"
          onClick={() => setRailCollapsed(true)}
        />
      )}

      {/* Collapsible Minimalist Left Rail (204px -> 0px Zen Mode via Cmd+\) */}
      <aside
        className={`studio-rail border-r flex flex-col tr-rail select-none ${railCollapsed ? 'collapsed' : ''}`}
        style={{ background: 'var(--bg-rail)', borderColor: 'var(--border)' }}
      >
        <div className="w-[204px] md:w-[204px] h-full flex flex-col">
          <div className="h-14 px-3.5 flex items-center justify-between shrink-0">
            <button
              type="button"
              onClick={() => selectView('chat')}
              className="flex items-center gap-2 px-1.5 py-1 rounded-[10px] hover-soft tr-fast"
            >
              <span
                className="w-6 h-6 rounded-[8px] flex items-center justify-center shrink-0"
                style={{ background: 'var(--brand)', color: '#FFFFFF' }}
              >
                <ArrowRight size={13} strokeWidth={2.4} />
              </span>
              <span className="font-semibold text-[15px] tracking-tight" style={{ color: 'var(--ink)' }}>Pegas</span>
              <span className="text-[10px] t-mono px-1.5 py-0.5 rounded-full" style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}>v{PEGAS_VERSION}</span>
            </button>
            <button
              type="button"
              onClick={() => setRailCollapsed(true)}
              title="收起侧栏进入禅模式 (⌘\)"
              aria-label="收起侧栏"
              className="p-1.5 rounded-[10px] hover-soft tr-fast"
              style={{ color: 'var(--ink-3)' }}
            >
              <PanelLeft size={16} strokeWidth={1.6} />
            </button>
          </div>

          {/* 4 Core Views */}
          <nav className="flex-1 overflow-y-auto clean-scroll px-2.5 pt-1 space-y-0.5" aria-label="主导航">
            {([
              ['chat', '对话', MessageSquare, 0],
              ['inbox', '收件箱', Inbox, inboxSummary.badgeCount],
              ['tasks', '任务', CheckSquare, pendingTaskCount],
              ['desk', '书桌', RefreshCw, deskCount],
            ] as const).map(([id, label, Icon, count]) => {
              const active = !focusedTask && view === id;
              const isWarnBadge = (id === 'inbox' && inboxSummary.actionCount > 0) || (id === 'tasks' && (taskCounts.decide > 0 || approvals.length > 0));
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => selectView(id)}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-[12px] t-sm font-medium tr-fast hover-soft"
                  style={
                    active
                      ? { background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }
                      : { color: 'var(--ink-2)' }
                  }
                >
                  <span className="flex items-center gap-2.5">
                    <Icon size={16} strokeWidth={1.6} />
                    <span>{label}</span>
                  </span>
                  {count > 0 && (
                    <span
                      className="t-sm t-num font-semibold"
                      style={{ color: isWarnBadge ? 'var(--warn)' : id === 'inbox' ? 'var(--brand)' : 'var(--ink-3)' }}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Bottom Fixed 2 Items: Memory & Projects + Preferences & Theme */}
          <div className="px-2.5 py-2.5 border-t space-y-0.5 shrink-0" style={{ borderColor: 'var(--border)' }}>
            <button
              type="button"
              onClick={() => selectView('knowledge')}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-[12px] t-sm font-medium tr-fast hover-soft"
              style={
                !focusedTask && view === 'knowledge'
                  ? { background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }
                  : { color: 'var(--ink-2)' }
              }
            >
              <BookOpen size={16} strokeWidth={1.6} />
              <span>记忆与项目</span>
            </button>

            <div className="flex items-center justify-between gap-1 pt-0.5">
              <button
                type="button"
                onClick={() => openPreferences('appearance')}
                className="flex-1 flex items-center justify-between px-3 py-2 rounded-[12px] t-sm font-medium tr-fast hover-soft"
                style={{ color: 'var(--ink-2)' }}
              >
                <span className="flex items-center gap-2.5">
                  <Settings size={15} strokeWidth={1.6} />
                  <span>设置</span>
                </span>
                <span className="t-sm" style={{ color: 'var(--ink-3)' }}>⌘,</span>
              </button>
              <button
                type="button"
                onClick={theme.toggleQuick}
                title={`切换浅色/暗色（当前：${theme.resolvedTheme === 'dark' ? '暗色' : '浅色'}）`}
                aria-label="切换外观主题"
                className="p-2 rounded-[12px] hover-soft tr-fast shrink-0"
                style={{ color: 'var(--ink-2)' }}
              >
                {theme.resolvedTheme === 'dark' ? <Sun size={16} strokeWidth={1.6} /> : <Moon size={16} strokeWidth={1.6} />}
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Stage */}
      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        {/* Whisper-Thin Top Bar with Centered Dynamic Capsule & Cmd+K */}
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

        {/* Views: Keep ConversationPage DOM mounted so scroll position never resets */}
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
              defaultExecutor={defaultExecutor}
              executors={executors}
              approvalPolicy={approvalPolicy}
              onOpenTask={openTaskFocus}
              onOpenPreferences={() => openPreferences('models')}
              onQuickSetting={handleQuickSetting}
              onRefresh={refresh}
            />
          </div>
          {focusedTask && (
            <TaskFocusView
              key={focusedTask.id}
              task={focusedTask}
              projects={projects}
              approvals={approvals}
              archived={archivedTaskIds.has(focusedTask.id)}
              onBack={closeTaskFocus}
              onOpenOtherTask={openOtherTaskFocus}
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
        </main>
      </div>

      {/* Native Top-Layer Modals */}
      <CommandPaletteModal
        open={cmdOpen}
        tasks={tasks}
        onClose={() => setCmdOpen(false)}
        onOpenTask={openTaskFocus}
        onNavigate={(next) => selectView(next)}
      />

      <PreferencesModal
        open={prefsOpen}
        initialSection={prefsSection}
        themePreference={theme.preference}
        systemTheme={theme.systemTheme}
        onThemeChange={theme.setPreference}
        onClose={() => setPrefsOpen(false)}
        onSettingsSaved={refresh}
      />
    </div>
  );
};
