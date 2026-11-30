import React, { useCallback, useEffect, useState } from 'react';
import { PEGAS_VERSION, type Project, type Task, type TimelineEvent } from '@pegas/contracts';
import {
  pegasApi,
  type ApprovalPolicy,
  type ExecutorHealthItem,
  type PendingApprovalItem,
} from './api/client.js';
import { usePegasSse } from './api/useSse.js';
import { DeskPage } from './components/DeskPage.js';
import { TaskDrawer } from './components/TaskDrawer.js';
import { ConversationPage } from './pages/ConversationPage.js';
import { BriefingPage, ProjectsPage, SettingsPage, UsagePage } from './pages/WorkspacePages.js';

type NavTab = 'conversation' | 'desk' | 'briefing' | 'projects' | 'usage' | 'settings';
const HIDDEN_TASKS_KEY = 'pegas_hidden_task_ids_v1';

function loadHiddenTaskIds(): string[] {
  try {
    const raw = localStorage.getItem(HIDDEN_TASKS_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

export const App: React.FC = () => {
  const [nav, setNav] = useState<NavTab>('conversation');
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [defaultExecutor, setDefaultExecutor] = useState('builtin');
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>('ask');
  const [executors, setExecutors] = useState<ExecutorHealthItem[]>([]);
  const [openTask, setOpenTask] = useState<Task | null>(null);
  const [searchQ, setSearchQ] = useState('');
  const [searchHits, setSearchHits] = useState<Array<{ kind: string; id: string; snippet: string }>>([]);
  const [approvals, setApprovals] = useState<PendingApprovalItem[]>([]);
  const [showReport, setShowReport] = useState(false);
  const [reportData, setReportData] = useState<{ generatedAt: string; activeCount: number; pendingApprovalCount: number; activeTasks: Task[]; recentTasks: Task[] } | null>(null);
  const [hiddenTaskIds, setHiddenTaskIds] = useState<string[]>(loadHiddenTaskIds);
  const [onlyActiveSidebar, setOnlyActiveSidebar] = useState(false);

  const hideTask = (id: string) => {
    setHiddenTaskIds((prev) => {
      const next = prev.includes(id) ? prev : [...prev, id];
      localStorage.setItem(HIDDEN_TASKS_KEY, JSON.stringify(next));
      return next;
    });
  };

  const hideCompletedTasks = () => {
    const doneIds = tasks.filter((t) => t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled').map((t) => t.id);
    setHiddenTaskIds((prev) => {
      const next = Array.from(new Set([...prev, ...doneIds]));
      localStorage.setItem(HIDDEN_TASKS_KEY, JSON.stringify(next));
      return next;
    });
  };

  const restoreHiddenTasks = () => {
    setHiddenTaskIds([]);
    localStorage.removeItem(HIDDEN_TASKS_KEY);
  };

  const visibleSidebarTasks = tasks.filter((t) => {
    if (hiddenTaskIds.includes(t.id)) return false;
    if (onlyActiveSidebar) return t.status === 'running' || t.status === 'clarifying' || t.status === 'waiting_approval';
    return true;
  });

  const activeCount = tasks.filter((t) => t.status === 'running' || t.status === 'clarifying' || t.status === 'waiting_approval').length;

  const refresh = useCallback(() => {
    pegasApi.listProjects().then((r) => setProjects(r.projects)).catch(() => undefined);
    pegasApi.listTasks().then((r) => setTasks(r.tasks)).catch(() => undefined);
    pegasApi.listTimeline().then((r) => setTimeline(r.events)).catch(() => undefined);
    pegasApi.getSettings().then((r) => {
      setHasApiKey(r.settings.hasApiKey);
      setDefaultExecutor(r.settings.defaultExecutor);
      setApprovalPolicy(r.settings.approvalPolicy ?? 'ask');
      setExecutors(r.executors);
    }).catch(() => undefined);
    pegasApi.listApprovals().then((r) => setApprovals(r.approvals)).catch(() => undefined);
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const sse = usePegasSse(refresh);

  const openLiveReport = () => {
    setShowReport(true);
    void pegasApi.getLiveReport().then(setReportData).catch(() => undefined);
  };

  const handleQuickSetting = async (patch: { defaultExecutor?: string; approvalPolicy?: ApprovalPolicy }) => {
    const res = await pegasApi.updateSettings(patch);
    setDefaultExecutor(res.settings.defaultExecutor);
    setApprovalPolicy(res.settings.approvalPolicy ?? 'ask');
  };

  const runSearch = async (q: string) => {
    setSearchQ(q);
    if (!q.trim()) {
      setSearchHits([]);
      return;
    }
    const res = await pegasApi.search(q).catch(() => ({ hits: [] }));
    setSearchHits(res.hits);
  };

  return (
    <div className="h-screen flex bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <aside className="w-60 border-r border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col p-3 gap-3">
        <div className="flex items-center justify-between px-2 py-1">
          <div>
            <div className="font-bold text-sm tracking-tight flex items-center gap-1.5"><span>Pegas</span><span className="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[10px] font-mono font-semibold text-indigo-600 dark:text-indigo-400">v{PEGAS_VERSION}</span></div>
            <div className="text-[10px] flex items-center gap-1.5 text-slate-500">
              <span className={`w-1.5 h-1.5 rounded-full ${sse.connected ? 'bg-emerald-500' : 'bg-amber-400'}`} />
              {sse.connected ? 'SSE 实时在线' : '等待连接后端'}
            </div>
          </div>
        </div>

        <nav className="space-y-1 text-xs">
          {([
            ['conversation', '对话'],
            ['desk', '书桌'],
            ['briefing', '每日简报'],
            ['projects', `项目 (${projects.length})`],
            ['usage', '用量统计'],
            ['settings', hasApiKey ? '模型与设置' : '模型与设置 · 未配置'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setNav(id)}
              className={`w-full text-left px-3 py-2 rounded-xl font-medium transition ${nav === id ? 'bg-slate-900 text-white dark:bg-indigo-500' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="pt-2 border-t border-slate-200/80 dark:border-slate-800 flex-1 overflow-y-auto space-y-1.5">
          <div className="px-1 flex items-center justify-between gap-1 text-[10px]">
            <span className="font-semibold text-slate-400">最近任务 ({visibleSidebarTasks.length})</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setOnlyActiveSidebar((v) => !v)}
                className={`px-1.5 py-0.5 rounded ${onlyActiveSidebar ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300' : 'text-slate-400 hover:text-slate-600'}`}
              >
                {onlyActiveSidebar ? '仅进行中' : '全部'}
              </button>
              <button type="button" onClick={hideCompletedTasks} title="隐藏已完成与失败任务" className="text-slate-400 hover:text-slate-600">
                清理
              </button>
            </div>
          </div>
          {visibleSidebarTasks.slice(0, 12).map((t) => (
            <div key={t.id} className="group relative rounded-xl bg-slate-50 dark:bg-slate-800/50 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs flex items-start">
              <button type="button" onClick={() => setOpenTask(t)} className="flex-1 min-w-0 text-left p-2 pr-6">
                <div className="font-medium truncate">{t.title}</div>
                <div className="text-[10px] text-slate-400 mt-0.5">{t.status} · {(sse.toolsByTask[t.id] ?? []).length} 工具调用</div>
              </button>
              <button
                type="button"
                title="隐藏此任务"
                onClick={() => hideTask(t.id)}
                className="absolute right-1.5 top-1.5 px-1 rounded text-slate-400 opacity-0 group-hover:opacity-100 hover:bg-slate-200 dark:hover:bg-slate-700 hover:text-slate-700 dark:hover:text-slate-200"
              >
                ×
              </button>
            </div>
          ))}
          {visibleSidebarTasks.length === 0 && (
            <div className="px-2 py-2 text-[11px] text-slate-400">暂无显示中的任务</div>
          )}
          {hiddenTaskIds.length > 0 && (
            <button type="button" onClick={restoreHiddenTasks} className="w-full text-center py-1 text-[10px] text-slate-400 hover:text-indigo-500">
              恢复已隐藏的 {hiddenTaskIds.length} 条任务
            </button>
          )}
        </div>
      </aside>

      <main className="flex-1 flex flex-col min-w-0">
        <header className="h-12 px-4 border-b border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="text-xs font-medium text-slate-500">个人 AI 指挥台</span>
            <button
              type="button"
              onClick={openLiveReport}
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium transition ${
                approvals.length > 0
                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200 ring-1 ring-amber-300 dark:ring-amber-700'
                  : activeCount > 0
                    ? 'bg-indigo-600 text-white shadow-sm hover:opacity-90'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200/70'
              }`}
            >
              {(approvals.length > 0 || activeCount > 0) && (
                <span className={`w-1.5 h-1.5 rounded-full animate-pulse ${approvals.length > 0 ? 'bg-amber-500' : 'bg-emerald-300'}`} />
              )}
              <span>实时汇报</span>
              {approvals.length > 0 && <span>· {approvals.length} 待审批</span>}
              {approvals.length === 0 && activeCount > 0 && <span>· {activeCount} 运行中</span>}
            </button>
          </div>
          <div className="relative">
            <input
              value={searchQ}
              onChange={(e) => void runSearch(e.target.value)}
              placeholder="全局检索记忆/任务 (Cmd+K)..."
              className="w-64 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1 text-xs focus:outline-none focus:border-slate-400"
            />
            {searchHits.length > 0 && (
              <div className="absolute right-0 mt-1 w-80 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-lg p-2 space-y-1 z-30 text-xs">
                {searchHits.map((h) => (
                  <div key={`${h.kind}-${h.id}`} className="p-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800">
                    <div className="text-[10px] font-mono text-indigo-500">{h.kind} · {h.id}</div>
                    <div className="truncate text-slate-600 dark:text-slate-300">{h.snippet}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </header>

        <div className="flex-1 overflow-y-auto">
          {nav === 'conversation' && (
            <ConversationPage
              timeline={timeline}
              tasks={tasks}
              projects={projects}
              approvals={approvals}
              toolsByTask={sse.toolsByTask}
              hasApiKey={hasApiKey}
              defaultExecutor={defaultExecutor}
              executors={executors}
              approvalPolicy={approvalPolicy}
              onOpenTask={setOpenTask}
              onOpenSettings={() => setNav('settings')}
              onOpenReport={openLiveReport}
              onQuickSetting={handleQuickSetting}
              onRefresh={refresh}
            />
          )}
          {nav === 'desk' && <DeskPage onPromoted={() => { refresh(); setNav('conversation'); }} />}
          {nav === 'briefing' && <BriefingPage />}
          {nav === 'projects' && <ProjectsPage projects={projects} onRefresh={refresh} />}
          {nav === 'usage' && <UsagePage />}
          {nav === 'settings' && <SettingsPage onSettingsSaved={refresh} />}
        </div>
      </main>

      {showReport && (
        <div className="fixed inset-0 z-50 bg-slate-950/40 flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold">实时进度汇报</span>
              <button type="button" onClick={() => setShowReport(false)} className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700">关闭</button>
            </div>
            <div className="text-slate-500">活跃任务：{reportData?.activeCount ?? activeCount} · 待审批：{approvals.length} · 更新时间：{reportData?.generatedAt?.slice(11, 19) ?? '--'}</div>
            {approvals.length > 0 && (
              <div className="space-y-2">
                <div className="font-semibold text-amber-600">待审批操作</div>
                {approvals.map((a) => (
                  <div key={a.id} className="p-2.5 rounded-xl bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 space-y-1.5">
                    <div className="font-medium">{a.summary}</div>
                    <div className="font-mono text-[10px] text-slate-500 break-all">{a.payloadPreview}</div>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => void pegasApi.resolveApproval(a.id, 'approved').then(refresh)} className="px-2.5 py-1 rounded-lg bg-slate-900 dark:bg-indigo-500 text-white">批准</button>
                      <button type="button" onClick={() => void pegasApi.resolveApproval(a.id, 'rejected').then(refresh)} className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700">拒绝</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="space-y-1.5 max-h-64 overflow-y-auto">
              {(reportData?.recentTasks ?? tasks.slice(0, 6)).map((t) => (
                <button key={t.id} type="button" onClick={() => { setShowReport(false); setOpenTask(t); }} className="w-full text-left p-2 rounded-xl bg-slate-50 dark:bg-slate-800/50 flex items-center justify-between hover:bg-slate-100 dark:hover:bg-slate-800">
                  <span className="truncate font-medium">{t.title}</span>
                  <span className="font-mono text-[10px] text-slate-500 shrink-0 ml-2">{t.status}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <TaskDrawer
        task={openTask}
        tools={openTask ? (sse.toolsByTask[openTask.id] ?? []) : []}
        liveDelta={openTask ? (sse.deltasByTask[openTask.id] ?? '') : ''}
        artifacts={[]}
        onClose={() => setOpenTask(null)}
      />
    </div>
  );
};
