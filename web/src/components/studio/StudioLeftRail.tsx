import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Moon,
  PanelLeft,
  Settings,
  Shield,
  Sun,
} from 'lucide-react';
import { PEGAS_VERSION, type Task, type TaskLivenessSnapshot } from '@pegas/contracts';
import { pegasApi, type ApprovalPolicy, type ScheduleItem } from '../../api/client.js';
import { PegasAvatar } from '../PegasAvatar.js';
import { cleanTaskTitle } from './conversation-feed.js';
import type { PrefSection } from './PreferencesModal.js';
import { RailSchedulesTab } from './RailSchedulesTab.js';
import { groupTasksForRail } from './task-filter.js';

export type RailTab = 'tasks' | 'schedules';

export interface StudioLeftRailProps {
  tasks: Task[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  focusedTaskId: string | null;
  railCollapsed: boolean;
  sseConnected: boolean;
  liveLogVisible: boolean;
  approvalPolicy: ApprovalPolicy;
  resolvedTheme: 'light' | 'dark';
  onCollapseRail: () => void;
  onSelectHome: () => void;
  onOpenTask: (task: Task) => void;
  onOpenCapabilities: () => void;
  onOpenPreferences: (sec: PrefSection) => void;
  onQuickSetting: (patch: { approvalPolicy: ApprovalPolicy }) => Promise<void>;
  onToggleLiveLog: () => void;
  onToggleTheme: () => void;
}

const POLICY_OPTIONS: Array<{ value: ApprovalPolicy; label: string }> = [
  { value: 'read_only', label: '只读' },
  { value: 'ask', label: '询问' },
  { value: 'workspace_auto', label: '工作区自动' },
];

export const StudioLeftRail: React.FC<StudioLeftRailProps> = ({
  tasks,
  livenessByTask,
  focusedTaskId,
  railCollapsed,
  sseConnected,
  liveLogVisible,
  approvalPolicy,
  resolvedTheme,
  onCollapseRail,
  onSelectHome,
  onOpenTask,
  onOpenCapabilities,
  onOpenPreferences,
  onQuickSetting,
  onToggleLiveLog,
  onToggleTheme,
}) => {
  const [tab, setTab] = useState<RailTab>('tasks');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [schedulesLoaded, setSchedulesLoaded] = useState(false);

  const groups = useMemo(() => groupTasksForRail(tasks, livenessByTask), [tasks, livenessByTask]);
  const decideCount = groups.decide.length;
  const activeScheduleCount = schedules.filter((s) => s.enabled !== false && s.dispatchMode !== 'off').length;

  const loadSchedules = useCallback(() => {
    pegasApi.listSchedules()
      .then((res) => {
        setSchedules(res.schedules ?? []);
        setSchedulesLoaded(true);
      })
      .catch(() => setSchedulesLoaded(true));
  }, []);

  useEffect(() => {
    if (tab === 'schedules' || !schedulesLoaded) loadSchedules();
  }, [tab, schedulesLoaded, loadSchedules]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderTaskRow = (t: Task, dotColor: string, isFailed = false) => {
    const active = focusedTaskId === t.id;
    return (
      <button
        key={t.id}
        type="button"
        onClick={() => onOpenTask(t)}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[10px] text-left tr-fast hover-soft"
        style={active ? { background: 'var(--bg-surface)', boxShadow: 'var(--shadow-btn-secondary)' } : undefined}
      >
        <span
          className="w-1.5 h-1.5 rounded-full shrink-0"
          style={{ background: isFailed ? 'var(--danger)' : dotColor }}
        />
        <span className="flex-1 min-w-0 truncate t-xs font-medium" style={{ color: active ? 'var(--ink)' : 'var(--ink-2)' }}>
          {cleanTaskTitle(t.title)}
        </span>
        {isFailed && (
          <span className="text-[10px] px-1 rounded shrink-0" style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}>
            失败
          </span>
        )}
        {!isFailed && t.status === 'completed' && !t.mergedAt && (
          <span className="text-[10px] shrink-0" style={{ color: 'var(--warn)' }}>待验收</span>
        )}
      </button>
    );
  };

  const renderGroup = (key: string, label: string, items: Task[], dotColor: string, showCount = true) => {
    if (items.length === 0) return null;
    const isCollapsed = Boolean(collapsedGroups[key]);
    return (
      <div key={key} className="space-y-0.5">
        <button
          type="button"
          onClick={() => toggleGroup(key)}
          className="w-full flex items-center justify-between px-2 py-1 rounded-md hover-soft text-[11px] font-medium"
          style={{ color: 'var(--ink-3)' }}
        >
          <span className="flex items-center gap-1">
            {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            <span>{label}</span>
          </span>
          {showCount && <span className="t-num">{items.length}</span>}
        </button>
        {!isCollapsed && (
          <div className="space-y-0.5">
            {items.map((t) => renderTaskRow(t, dotColor, t.status === 'failed'))}
          </div>
        )}
      </div>
    );
  };

  const hasHistory = groups.today.length > 0 || groups.yesterday.length > 0 || groups.last7Days.length > 0;

  return (
    <aside
      className={`studio-rail border-r flex flex-col tr-rail select-none overflow-hidden ${railCollapsed ? 'collapsed' : ''}`}
      style={{ background: 'var(--bg-rail)', borderColor: 'var(--border)' }}
    >
      <div className="w-[244px] h-full flex flex-col">
        <div className="h-14 px-3 flex items-center justify-between shrink-0">
          <button
            type="button"
            onClick={onSelectHome}
            className="flex items-center gap-2 px-1.5 py-1 rounded-[10px] hover-soft tr-fast"
          >
            <PegasAvatar size={26} />
            <span className="font-semibold text-[15px] tracking-tight" style={{ color: 'var(--ink)' }}>Pegas</span>
            <span className="text-[10px] t-mono px-1.5 py-0.5 rounded-full" style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}>
              v{PEGAS_VERSION}
            </span>
          </button>
          <button
            type="button"
            onClick={onCollapseRail}
            title="收起侧栏 (⌘\)"
            aria-label="收起侧栏"
            className="p-1.5 rounded-[10px] hover-soft tr-fast"
            style={{ color: 'var(--ink-3)' }}
          >
            <PanelLeft size={16} strokeWidth={1.6} />
          </button>
        </div>

        <div className="px-2.5 pb-2 shrink-0">
          <div className="grid grid-cols-2 p-0.5 rounded-[10px] studio-well" role="tablist" aria-label="侧栏视图">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'tasks'}
              onClick={() => setTab('tasks')}
              className="flex items-center justify-center gap-1.5 py-1.5 rounded-[8px] t-xs font-medium tr-fast"
              style={tab === 'tasks' ? { background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' } : { color: 'var(--ink-3)' }}
            >
              <span>任务</span>
              {decideCount > 0 && (
                <span className="px-1.5 py-0.2 rounded-full text-[10px] font-semibold t-num" style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}>
                  {decideCount}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'schedules'}
              onClick={() => setTab('schedules')}
              className="flex items-center justify-center gap-1.5 py-1.5 rounded-[8px] t-xs font-medium tr-fast"
              style={tab === 'schedules' ? { background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' } : { color: 'var(--ink-3)' }}
            >
              <span>定时</span>
              {activeScheduleCount > 0 && (
                <span className="text-[10px] t-num" style={{ color: 'var(--ink-3)' }}>{activeScheduleCount}</span>
              )}
            </button>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto clean-scroll px-2 pb-2 space-y-2.5" aria-label={tab === 'tasks' ? '任务列表' : '定时任务列表'}>
          {tab === 'tasks' ? (
            <>
              {renderGroup('decide', '待我拍板', groups.decide, 'var(--warn)')}
              {renderGroup('running', '进行中', groups.running, 'var(--ok)')}
              {(groups.decide.length > 0 || groups.running.length > 0) && hasHistory && (
                <div className="border-t mx-2 my-1" style={{ borderColor: 'var(--border)' }} />
              )}
              {renderGroup('today', '今天', groups.today, 'var(--ink-3)', false)}
              {renderGroup('yesterday', '昨天', groups.yesterday, 'var(--ink-3)', false)}
              {renderGroup('last7Days', '最近 7 天', groups.last7Days, 'var(--ink-3)', false)}
              {groups.decide.length === 0 && groups.running.length === 0 && !hasHistory && (
                <div className="px-3 py-8 text-center t-xs" style={{ color: 'var(--ink-3)' }}>
                  暂无活跃或近 7 天任务
                </div>
              )}
            </>
          ) : (
            <RailSchedulesTab schedules={schedules} onChange={setSchedules} onReload={loadSchedules} />
          )}
        </nav>

        <div className="px-2.5 py-2 border-t space-y-1 shrink-0" style={{ borderColor: 'var(--border)' }}>
          <button
            type="button"
            onClick={onOpenCapabilities}
            className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-[10px] t-xs font-medium tr-fast hover-soft"
            style={{ color: 'var(--ink-2)' }}
          >
            <BookOpen size={15} strokeWidth={1.6} />
            <span>能力与记忆</span>
          </button>

          <div className="flex items-center justify-between gap-1">
            <button
              type="button"
              onClick={() => onOpenPreferences('models')}
              className="flex-1 flex items-center justify-between px-2.5 py-1.5 rounded-[10px] t-xs font-medium tr-fast hover-soft"
              style={{ color: 'var(--ink-2)' }}
            >
              <span className="flex items-center gap-2.5">
                <Settings size={15} strokeWidth={1.6} />
                <span>设置与用量</span>
              </span>
              <span className="text-[11px]" style={{ color: 'var(--ink-3)' }}>⌘,</span>
            </button>
            <button
              type="button"
              onClick={onToggleTheme}
              title={`切换浅色/暗色（当前：${resolvedTheme === 'dark' ? '暗色' : '浅色'}）`}
              aria-label="切换外观主题"
              className="p-1.5 rounded-[10px] hover-soft tr-fast shrink-0"
              style={{ color: 'var(--ink-2)' }}
            >
              {resolvedTheme === 'dark' ? <Sun size={15} strokeWidth={1.6} /> : <Moon size={15} strokeWidth={1.6} />}
            </button>
          </div>

          <div className="flex items-center justify-between gap-2 px-2 pt-1">
            <label className="flex items-center gap-1.5 min-w-0">
              <Shield size={12} style={{ color: 'var(--ink-3)' }} className="shrink-0" />
              <select
                aria-label="权限预设"
                value={approvalPolicy}
                onChange={(e) => void onQuickSetting({ approvalPolicy: e.target.value as ApprovalPolicy })}
                className="bg-transparent text-[11px] font-medium focus:outline-none cursor-pointer"
                style={{ color: 'var(--ink-2)' }}
              >
                {POLICY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </label>

            <button
              type="button"
              onClick={onToggleLiveLog}
              title={liveLogVisible ? '隐藏底部实时日志条' : '点击展开底部实时日志条 (LIVE LOG)'}
              aria-label="切换实时日志条"
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full hover-soft text-[11px] tr-fast"
              style={{ color: liveLogVisible ? 'var(--brand)' : 'var(--ink-3)' }}
            >
              <span
                className="w-2 h-2 rounded-full"
                style={{ background: sseConnected ? 'var(--ok)' : 'var(--warn)' }}
              />
              <span>{sseConnected ? '在线' : '重连'}</span>
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
};
