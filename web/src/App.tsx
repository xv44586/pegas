import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Moon, PanelLeft, PanelRight, Search, Sun } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import { getDesktopBridge } from './api/client.js';
import { useAllLiveness, useSseConnected } from './api/live-task-store.js';
import { PegasAvatar } from './components/PegasAvatar.js';
import { EmergencyContext, useEmergencyStatus } from './hooks/useEmergencyStatus.js';
import { CapabilitiesModal, type CapabilitiesTab } from './components/studio/CapabilitiesModal.js';
import { EmergencyStopButton } from './components/studio/EmergencyStopButton.js';
import { LiveLogTicker } from './components/studio/LiveLogTicker.js';
import { NotificationsBell } from './components/studio/NotificationsModal.js';
import type { PrefSection } from './components/studio/PreferencesModal.js';
import { StudioLeftRail } from './components/studio/StudioLeftRail.js';
import { cleanTaskTitle } from './components/studio/conversation-feed.js';
import { useArchivedTasks } from './hooks/useArchivedTasks.js';
import { readTaskLocation, useTaskLocation } from './hooks/useTaskLocation.js';
import { useRailCollapse } from './hooks/useRailCollapse.js';
import { useTheme } from './hooks/useTheme.js';
import { useUnlistedTask } from './hooks/useUnlistedTask.js';
import { useWorkspaceData } from './hooks/useWorkspaceData.js';
import { ConversationPage } from './pages/ConversationPage.js';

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

export const App: React.FC = () => {
  const { location, navigate, openDelivery, closeDelivery, close: closeTaskFocus } = useTaskLocation();
  const { taskId: focusedTaskId } = location;
  const mainRef = useRef<HTMLElement>(null);
  const previousFocus = useRef(focusedTaskId);
  const lastFocusedTaskIdRef = useRef<string | null>(focusedTaskId);
  const [railCollapsed, setRailCollapsed] = useRailCollapse();
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const [liveLogVisible, setLiveLogVisible] = useState(false);
  const [capability, setCapability] = useState<CapabilitiesTab | null>(null);
  const capabilitiesOpen = capability !== null;
  const emergency = useEmergencyStatus();
  const [archiveModalTask, setArchiveModalTask] = useState<Task | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [prefsSection, setPrefsSection] = useState<PrefSection>('models');

  const theme = useTheme();
  const {
    projects, tasks, focusedTaskVersion, schedulesVersion, timeline, hasMoreTimeline, loadingOlderTimeline, loadOlderTimeline,
    approvals, outboxItems, llmConfigured, routingV3, settingsUnavailable, approvalPolicy,
    refresh, refreshInbox, patchTask, handleQuickSetting,
  } = useWorkspaceData(focusedTaskId);

  const {
    task: focusedTask, listedTask, detail: focusedDetail, error: focusError, patchArchive, retry: retryFocus,
  } = useUnlistedTask(focusedTaskId, tasks, focusedTaskVersion);

  const tasksForArchive = focusedTask && !listedTask ? [...tasks, focusedTask] : tasks;
  const patchArchiveState = useCallback((task: Task) => {
    if (task.id === focusedTaskId && !listedTask) patchArchive(task);
    else patchTask(task);
  }, [focusedTaskId, listedTask, patchArchive, patchTask]);

  const { archivedTaskIds, toggleArchiveTask, unarchiveTask } = useArchivedTasks(tasksForArchive, refresh, patchArchiveState);
  const sseConnected = useSseConnected();
  const livenessByTask = useAllLiveness();

  useEffect(() => {
    if (focusedTaskId) lastFocusedTaskIdRef.current = focusedTaskId;
    if (previousFocus.current === focusedTaskId) return;
    previousFocus.current = focusedTaskId;
    setArchiveModalTask((task) => (task?.id === focusedTaskId ? task : null));
    if (!focusedTaskId) setDrawerExpanded(false);
  }, [focusedTaskId]);

  useEffect(() => {
    if (!focusedTask) return;
    const prevTitle = document.title;
    document.title = `${cleanTaskTitle(focusedTask.title)} · Pegas`;
    return () => { document.title = prevTitle; };
  }, [focusedTask?.title]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || document.querySelector('dialog[open]')) return;
        if (cmdOpen || prefsOpen || capabilitiesOpen || archiveModalTask) return;
        const target = e.target as HTMLElement | null;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
        if (focusedTaskId && !focusedTask) {
          e.preventDefault();
          closeTaskFocus();
        }
        return;
      }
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
        setPrefsSection('models');
        setPrefsOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cmdOpen, prefsOpen, capabilitiesOpen, archiveModalTask, focusedTaskId, focusedTask, closeTaskFocus]);

  const openPreferences = useCallback((sec: PrefSection = 'models') => {
    setPrefsSection(sec);
    setPrefsOpen(true);
  }, []);
  const openCuaSetup = useCallback(() => openPreferences('channels'), [openPreferences]);

  const openTaskFocus = useCallback((task: Task) => {
    navigate(task.id, 'chat');
    if (typeof window !== 'undefined' && window.innerWidth < 1280) {
      setRailCollapsed(true);
    }
  }, [navigate]);

  const goHome = useCallback(() => {
    setDrawerExpanded(false);
    navigate(null, 'chat');
  }, [navigate]);

  const openOtherTaskFocus = useCallback((id: string, snapshot?: Task) => {
    if (readTaskLocation(window).taskId !== focusedTaskId) return;
    if (snapshot?.id === id) patchTask(snapshot);
    navigate(id, 'chat');
  }, [focusedTaskId, navigate, patchTask]);

  const fallbackDrawerTaskId = lastFocusedTaskIdRef.current ?? tasks[0]?.id ?? null;
  const toggleRightDrawer = useCallback(() => {
    if (focusedTaskId) {
      goHome();
      return;
    }
    if (fallbackDrawerTaskId) {
      navigate(fallbackDrawerTaskId, 'chat');
      if (typeof window !== 'undefined' && window.innerWidth < 1280) {
        setRailCollapsed(true);
      }
    }
  }, [focusedTaskId, goHome, fallbackDrawerTaskId, navigate]);

  if (routingV3 === undefined) {
    return (
      <main className="h-dvh flex flex-col items-center justify-center gap-3 bg-[var(--bg)] text-[var(--ink)]">
        <PegasAvatar size={52} />
        <p role="status" className="t-sm">{settingsUnavailable ? '暂时无法读取 Pegas 设置。' : '正在连接 Pegas…'}</p>
        {settingsUnavailable && <button type="button" className="btn-sec px-3 py-1.5" onClick={refresh}>重试连接</button>}
      </main>
    );
  }

  return (
    <EmergencyContext.Provider value={emergency.status}>
    <div className="h-dvh w-full flex overflow-hidden" style={{ background: 'var(--bg)', color: 'var(--ink)' }}>
      {!railCollapsed && (
        <div
          className="fixed inset-0 z-30 bg-black/25 md:hidden"
          onClick={() => setRailCollapsed(true)}
        />
      )}

      <StudioLeftRail
        tasks={tasks}
        livenessByTask={livenessByTask}
        focusedTaskId={focusedTaskId}
        emergency={emergency.status}
        onOpenSchedules={() => setCapability('schedules')}
        railCollapsed={railCollapsed}
        sseConnected={sseConnected}
        liveLogVisible={liveLogVisible}
        onCollapseRail={() => setRailCollapsed(true)}
        onSelectHome={goHome}
        onOpenTask={openTaskFocus}
        onOpenCapabilities={() => setCapability('memory')}
        onOpenPreferences={openPreferences}
        onToggleLiveLog={() => setLiveLogVisible((v) => !v)}
      />

      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        <header className="h-14 px-4 sm:px-6 flex items-center justify-between gap-2 shrink-0 relative z-20 border-b" style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}>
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
              主对话
            </span>
            {!sseConnected && (
              <span
                role="status"
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full t-xs shrink-0"
                style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}
              >
                <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: 'var(--warn)' }} />
                连接恢复中
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <EmergencyStopButton emergency={emergency.status} onStatus={emergency.update} tasks={tasks} onRefresh={refresh} />
            <button type="button" onClick={() => setCmdOpen(true)} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full btn-sec t-sm shrink-0" aria-label="全局检索 (⌘K)">
              <Search size={14} strokeWidth={1.6} style={{ color: 'var(--ink-3)' }} />
              <span className="hidden sm:inline" style={{ color: 'var(--ink-3)' }}>⌘K</span>
            </button>
            <NotificationsBell items={outboxItems} approvals={approvals} tasks={tasks} onOpenTask={openTaskFocus} onRefreshInbox={refreshInbox} />
            <button
              type="button"
              onClick={toggleRightDrawer}
              disabled={!focusedTaskId && !fallbackDrawerTaskId}
              title={focusedTaskId ? '收起任务面板' : '展开任务面板'}
              aria-label={focusedTaskId ? '收起任务面板' : '展开任务面板'}
              aria-pressed={Boolean(focusedTaskId)}
              className="p-1.5 rounded-[10px] hover-soft tr-fast shrink-0 disabled:opacity-35 disabled:pointer-events-none"
              style={{ color: focusedTaskId ? 'var(--ink)' : 'var(--ink-2)', background: focusedTaskId ? 'var(--bg-soft)' : undefined }}
            >
              <PanelRight size={16} strokeWidth={1.6} />
            </button>
            <button
              type="button"
              onClick={theme.toggleQuick}
              title={`切换浅色/暗色（当前：${theme.resolvedTheme === 'dark' ? '暗色' : '浅色'}）`}
              aria-label="切换外观主题"
              className="p-1.5 rounded-[10px] hover-soft tr-fast shrink-0"
              style={{ color: 'var(--ink-2)' }}
            >
              {theme.resolvedTheme === 'dark' ? <Sun size={16} strokeWidth={1.6} /> : <Moon size={16} strokeWidth={1.6} />}
            </button>
          </div>
        </header>

        {/* Center Main Chat + Unified Single-Component Right Drawer */}
        <main ref={mainRef} tabIndex={-1} className="flex-1 min-h-0 flex overflow-hidden relative outline-none">
          <div className={focusedTaskId && drawerExpanded ? 'hidden' : 'flex-1 min-w-0 h-full'}>
            <ConversationPage
              timeline={timeline}
              hasMoreTimeline={hasMoreTimeline}
              loadingOlderTimeline={loadingOlderTimeline}
              onLoadOlderTimeline={loadOlderTimeline}
              tasks={tasks}
              projects={projects}
              approvals={approvals}
              livenessByTask={livenessByTask}
              llmConfigured={llmConfigured}
              routingV3={routingV3}
              approvalPolicy={approvalPolicy}
              onOpenTask={openTaskFocus}
              onOpenSession={openOtherTaskFocus}
              onOpenDelivery={openDelivery}
              onOpenPreferences={() => openPreferences('models')}
              onQuickSetting={handleQuickSetting}
              onRefresh={refresh}
            />
          </div>

          {focusedTaskId && (
            <section
              aria-label="任务实时现场抽屉"
              className={
                drawerExpanded
                  ? 'flex-1 min-w-0 h-full flex flex-col overflow-hidden'
                  : 'fixed inset-0 z-30 md:static md:z-auto md:w-[min(520px,48%)] xl:w-[min(560px,46%)] max-w-full shrink-0 h-full flex flex-col overflow-hidden md:border-l'
              }
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              {!focusedTask ? (
                <div className="flex flex-col items-center justify-center h-full gap-3 px-4">
                  <p role="status" className="t-sm">
                    {focusError === 'missing' ? '找不到这个事项。' : focusError ? '暂时无法加载事项。' : '正在加载事项…'}
                  </p>
                  <div className="flex gap-2">
                    {focusError === 'unavailable' && (
                      <button type="button" className="btn-sec rounded-lg px-3 py-1.5 t-sm" onClick={retryFocus}>重试</button>
                    )}
                    <button type="button" className="btn-sec rounded-lg px-3 py-1.5 t-sm" onClick={closeTaskFocus}>关闭抽屉</button>
                  </div>
                </div>
              ) : (
                <Suspense fallback={null}>
                  <TaskFocusView
                    key={focusedTask.id}
                    task={focusedTask}
                    initialDetail={focusedDetail}
                    selectedApprovalId={location.approvalId}
                    selectedDelivery={location.deliveryId ? {
                      id: location.deliveryId,
                      onClose: () => {
                        closeDelivery();
                        mainRef.current?.focus({ preventScroll: true });
                      },
                    } : undefined}
                    projects={projects}
                    approvals={approvals}
                    archived={archivedTaskIds.has(focusedTask.id)}
                    routingV3={routingV3}
                    backLabel="收起"
                    expanded={drawerExpanded}
                    onToggleExpand={() => setDrawerExpanded((v) => !v)}
                    onBack={closeTaskFocus}
                    onOpenOtherTask={openOtherTaskFocus}
                    onOpenDelivery={openDelivery}
                    onOpenArchive={setArchiveModalTask}
                    onOpenCuaSetup={getDesktopBridge()?.setupDoctor ? openCuaSetup : undefined}
                    onToggleArchive={toggleArchiveTask}
                    onUnarchive={unarchiveTask}
                    onRefresh={refresh}
                  />
                </Suspense>
              )}
            </section>
          )}
        </main>

        <LiveLogTicker
          visible={liveLogVisible}
          connected={sseConnected}
          onClose={() => setLiveLogVisible(false)}
        />
      </div>

      <CapabilitiesModal
        key={capability}
        initialTab={capability ?? undefined}
        schedulesVersion={schedulesVersion}
        open={capabilitiesOpen}
        projects={projects}
        onClose={() => setCapability(null)}
        onRefresh={refresh}
        onOpenTask={(taskId) => navigate(taskId, 'chat')}
      />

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
            onOpenCapabilities={() => setCapability('memory')}
          />
        )}
        {prefsOpen && (
          <PreferencesModal
            open={prefsOpen}
            initialSection={prefsSection}
            themePreference={theme.preference}
            systemTheme={theme.systemTheme}
            onThemeChange={theme.setPreference}
            liveLogVisible={liveLogVisible}
            onToggleLiveLog={() => setLiveLogVisible((v) => !v)}
            onClose={() => setPrefsOpen(false)}
            onSettingsSaved={refresh}
          />
        )}
      </Suspense>
    </div>
    </EmergencyContext.Provider>
  );
};
