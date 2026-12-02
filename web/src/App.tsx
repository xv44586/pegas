import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowRight, BookOpen, CheckSquare, Inbox, MessageSquare, Moon, PanelLeft, RefreshCw, Search, Settings, Sun } from 'lucide-react';
import type { OutboxMessageRecord, Project, Task, TimelineEvent } from '@pegas/contracts';
import { pegasApi, type ApprovalPolicy, type ExecutorHealthItem, type PendingApprovalItem } from './api/client.js';
import { usePegasSse } from './api/useSse.js';
import { DeskPage } from './components/DeskPage.js';
import { CommandPaletteModal } from './components/studio/CommandPaletteModal.js';
import { DynamicCapsule } from './components/studio/DynamicCapsule.js';
import { buildInboxModel } from './components/studio/inbox-model.js';
import { PreferencesModal, type PrefSection } from './components/studio/PreferencesModal.js';
import { TaskArchiveModal } from './components/studio/TaskArchiveModal.js';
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
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [approvals, setApprovals] = useState<PendingApprovalItem[]>([]);
  const [outboxItems, setOutboxItems] = useState<OutboxMessageRecord[]>([]);
  const [deskCount, setDeskCount] = useState(0);
  const [yesterdaySpendUsd, setYesterdaySpendUsd] = useState<number | null>(null);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [defaultExecutor, setDefaultExecutor] = useState('builtin');
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>('ask');
  const [executors, setExecutors] = useState<ExecutorHealthItem[]>([]);
  const [openTask, setOpenTask] = useState<Task | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [prefsSection, setPrefsSection] = useState<PrefSection>('appearance');

  const theme = useTheme();

  const refreshInbox = useCallback(() => {
    pegasApi.getInbox().then((r) => setOutboxItems(r.items ?? [])).catch(() => undefined);
  }, []);

  const refresh = useCallback(() => {
    pegasApi.listProjects().then((r) => setProjects(r.projects)).catch(() => undefined);
    pegasApi.listTasks().then((r) => setTasks(r.tasks)).catch(() => undefined);
    pegasApi.listTimeline().then((r) => setTimeline(r.events)).catch(() => undefined);
    pegasApi.listApprovals().then((r) => setApprovals(r.approvals)).catch(() => undefined);
    refreshInbox();
    pegasApi.listDesks().then((r) => setDeskCount(r.desks.length)).catch(() => undefined);
    pegasApi.getBriefing().then((r) => setYesterdaySpendUsd(r.briefing.yesterdaySpendUsd)).catch(() => undefined);
    pegasApi.getSettings().then((r) => {
      setHasApiKey(r.settings.hasApiKey);
      setDefaultExecutor(r.settings.defaultExecutor);
      setApprovalPolicy(r.settings.approvalPolicy ?? 'ask');
      setExecutors(r.executors);
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const sse = usePegasSse(refresh);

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

  const handleQuickSetting = async (patch: { defaultExecutor?: string; approvalPolicy?: ApprovalPolicy }) => {
    const res = await pegasApi.updateSettings(patch);
    setDefaultExecutor(res.settings.defaultExecutor);
    setApprovalPolicy(res.settings.approvalPolicy ?? 'ask');
  };

  const openPreferences = (sec: PrefSection = 'models') => {
    setPrefsSection(sec);
    setPrefsOpen(true);
  };

  const pendingTaskCount = tasks.filter(
    (t) => t.status === 'running' || t.status === 'waiting_approval' || t.status === 'waiting_continue' || t.status === 'clarifying',
  ).length;

  const inboxSummary = useMemo(
    () => buildInboxModel({ approvals, tasks, livenessByTask: sse.livenessByTask, outboxItems }),
    [approvals, tasks, sse.livenessByTask, outboxItems],
  );

  const selectView = (next: CoreView) => {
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
              const active = view === id;
              const isWarnBadge = (id === 'inbox' && inboxSummary.actionCount > 0) || (id === 'tasks' && approvals.length > 0);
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
                view === 'knowledge'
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
              {VIEW_LABELS[view]}
            </span>
          </div>

          <DynamicCapsule
            tasks={tasks}
            approvals={approvals}
            livenessByTask={sse.livenessByTask}
            unreadInboxCount={inboxSummary.unreadCount}
            yesterdaySpendUsd={yesterdaySpendUsd}
            connected={sse.connected}
            onOpenTask={setOpenTask}
            onOpenBudget={(approvalId) => {
              selectView('chat');
              requestAnimationFrame(() => document.getElementById(approvalId)?.focus());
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
          <div className={view === 'chat' ? 'h-full' : 'hidden h-full'}>
            <ConversationPage
              timeline={timeline}
              tasks={tasks}
              projects={projects}
              approvals={approvals}
              toolsByTask={sse.toolsByTask}
              activityByTask={sse.activityByTask}
              deltasByTask={sse.deltasByTask}
              livenessByTask={sse.livenessByTask}
              hasApiKey={hasApiKey}
              defaultExecutor={defaultExecutor}
              executors={executors}
              approvalPolicy={approvalPolicy}
              onOpenTask={setOpenTask}
              onOpenPreferences={() => openPreferences('models')}
              onQuickSetting={handleQuickSetting}
              onRefresh={refresh}
            />
          </div>
          {view === 'inbox' && (
            <InboxPage
              approvals={approvals}
              tasks={tasks}
              livenessByTask={sse.livenessByTask}
              outboxItems={outboxItems}
              onOpenTask={setOpenTask}
              onRefresh={refresh}
              onRefreshInbox={refreshInbox}
            />
          )}
          {view === 'tasks' && (
            <TasksPage
              tasks={tasks}
              projects={projects}
              livenessByTask={sse.livenessByTask}
              onOpenTask={setOpenTask}
              onRefresh={refresh}
            />
          )}
          {view === 'desk' && <DeskPage onPromoted={() => { refresh(); setView('chat'); }} />}
          {view === 'knowledge' && <KnowledgePage projects={projects} onRefresh={refresh} />}
        </main>
      </div>

      {/* Native Top-Layer Modals */}
      <TaskArchiveModal
        task={openTask}
        projects={projects}
        tools={openTask ? (sse.toolsByTask[openTask.id] ?? []) : []}
        liveDelta={openTask ? (sse.deltasByTask[openTask.id] ?? '') : ''}
        liveness={openTask ? sse.livenessByTask[openTask.id] : undefined}
        onClose={() => setOpenTask(null)}
        onRefresh={refresh}
      />

      <CommandPaletteModal
        open={cmdOpen}
        tasks={tasks}
        onClose={() => setCmdOpen(false)}
        onOpenTask={setOpenTask}
        onNavigate={(next) => setView(next)}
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
