import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Ban,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Clock,
  HelpCircle,
  ListChecks,
  Loader2,
  PanelLeft,
  PauseCircle,
  Settings,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { PEGAS_VERSION, type Task, type TaskLivenessSnapshot } from '@pegas/contracts';
import { pegasApi, type ScheduleItem } from '../../api/client.js';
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
  schedulesVersion?: number;
  railCollapsed: boolean;
  sseConnected: boolean;
  liveLogVisible: boolean;
  onCollapseRail: () => void;
  onSelectHome: () => void;
  onOpenTask: (task: Task) => void;
  onOpenCapabilities: () => void;
  onOpenPreferences: (sec: PrefSection) => void;
  onToggleLiveLog: () => void;
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.floor((Date.now() - ts) / 60_000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const d = new Date(ts);
  const now = new Date();
  const timeStr = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const dayKey = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  if (dayKey(d) === dayKey(now)) return `今天 ${timeStr}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(d) === dayKey(yesterday)) return `昨天 ${timeStr}`;
  const diffDays = Math.max(1, Math.floor((Date.now() - ts) / 86_400_000));
  return `${diffDays} 天前`;
}

function renderTaskStatusIcon(t: Task): React.ReactNode {
  if (t.status === 'waiting_approval') {
    return <span title="待批准" className="shrink-0 inline-flex"><ShieldAlert size={14} strokeWidth={1.8} style={{ color: 'var(--warn)' }} /></span>;
  }
  if (t.status === 'clarifying') {
    return <span title="待回答" className="shrink-0 inline-flex"><HelpCircle size={14} strokeWidth={1.8} style={{ color: 'var(--warn)' }} /></span>;
  }
  if (t.status === 'waiting_continue') {
    return <span title="预算暂停" className="shrink-0 inline-flex"><PauseCircle size={14} strokeWidth={1.8} style={{ color: 'var(--warn)' }} /></span>;
  }
  if (t.status === 'running') {
    return <span title="进行中" className="shrink-0 inline-flex"><Loader2 size={14} strokeWidth={1.8} className="animate-spin" style={{ color: 'var(--ok)' }} /></span>;
  }
  if (t.status === 'queued') {
    return <span title="排队中" className="shrink-0 inline-flex"><Clock size={14} strokeWidth={1.8} style={{ color: 'var(--brand)' }} /></span>;
  }
  if (t.status === 'failed') {
    return <span title="执行失败" className="shrink-0 inline-flex"><XCircle size={14} strokeWidth={1.8} style={{ color: 'var(--danger)' }} /></span>;
  }
  if (t.status === 'cancelled') {
    return <span title="已中止" className="shrink-0 inline-flex"><Ban size={14} strokeWidth={1.8} style={{ color: 'var(--ink-3)' }} /></span>;
  }
  if (t.status === 'completed' && !t.mergedAt) {
    return <span title="待验收" className="shrink-0 inline-flex"><ClipboardCheck size={14} strokeWidth={1.8} style={{ color: 'var(--warn)' }} /></span>;
  }
  return <span title="已验收" className="shrink-0 inline-flex"><CheckCircle2 size={14} strokeWidth={1.8} style={{ color: 'var(--ok)', opacity: 0.78 }} /></span>;
}

function taskRowSubtitle(t: Task): string {
  if (t.status === 'waiting_approval') return '需要你批准操作';
  if (t.status === 'clarifying') return '需要你补充确认';
  if (t.status === 'waiting_continue') return '已达预算上限，待继续';
  if (t.status === 'running') return '正在执行…';
  if (t.status === 'queued') return '排队等待执行…';
  if (t.status === 'failed') return '执行失败，点击复盘/重试';
  if (t.status === 'cancelled') return '已中止';
  if (t.status === 'completed' && !t.mergedAt) return '待验收';
  return '已验收';
}

export const StudioLeftRail: React.FC<StudioLeftRailProps> = ({
  tasks,
  livenessByTask,
  focusedTaskId,
  schedulesVersion = 0,
  railCollapsed,
  sseConnected,
  liveLogVisible,
  onCollapseRail,
  onSelectHome,
  onOpenTask,
  onOpenCapabilities,
  onOpenPreferences,
  onToggleLiveLog,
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
    if (tab === 'schedules' || !schedulesLoaded || schedulesVersion > 0) loadSchedules();
  }, [tab, schedulesLoaded, schedulesVersion, loadSchedules]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderTaskRow = (t: Task) => {
    const active = focusedTaskId === t.id;
    const title = cleanTaskTitle(t.title);
    const timeText = formatRelativeTime(t.updatedAt ?? t.createdAt);
    return (
      <button
        key={t.id}
        type="button"
        title={title}
        onClick={() => onOpenTask(t)}
        className="w-full text-left px-2.5 py-2 rounded-[10px] tr-fast hover-soft"
        style={active ? { background: 'var(--bg-surface)', boxShadow: 'var(--shadow-btn-secondary)' } : undefined}
      >
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span className="flex-1 min-w-0 truncate t-xs font-medium" style={{ color: 'var(--ink)' }}>
            {title}
          </span>
          {renderTaskStatusIcon(t)}
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--ink-3)' }}>
          <span className="truncate">{taskRowSubtitle(t)}</span>
          {timeText && <span className="shrink-0 t-num">{timeText}</span>}
        </div>
      </button>
    );
  };

  const renderGroup = (key: string, label: string, items: Task[]) => {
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
          <span className="t-num opacity-75">{items.length}</span>
        </button>
        {!isCollapsed && (
          <div className="space-y-0.5">
            {items.map((t) => renderTaskRow(t))}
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
              <ListChecks size={13} strokeWidth={1.7} />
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
              <CalendarClock size={13} strokeWidth={1.7} />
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
              {renderGroup('decide', '待我拍板', groups.decide)}
              {renderGroup('running', '进行中', groups.running)}
              {(groups.decide.length > 0 || groups.running.length > 0) && hasHistory && (
                <div className="border-t mx-2 my-1" style={{ borderColor: 'var(--border)' }} />
              )}
              {renderGroup('today', '今天', groups.today)}
              {renderGroup('yesterday', '昨天', groups.yesterday)}
              {renderGroup('last7Days', '最近 7 天', groups.last7Days)}
              {groups.decide.length === 0 && groups.running.length === 0 && !hasHistory ? (
                <div className="px-3 py-8 text-center t-xs" style={{ color: 'var(--ink-3)' }}>
                  暂无活跃或近 7 天任务
                </div>
              ) : (
                <div className="px-2 pt-1 text-[11px] opacity-70" style={{ color: 'var(--ink-3)' }}>
                  更早记录已自动归档 · 按 ⌘K 搜索
                </div>
              )}
            </>
          ) : (
            <RailSchedulesTab schedules={schedules} onChange={setSchedules} onReload={loadSchedules} />
          )}
        </nav>

        <div className="px-2.5 py-2.5 border-t space-y-2 shrink-0" style={{ borderColor: 'var(--border)' }}>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={onOpenCapabilities}
              className="flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-[10px] t-xs font-medium border tr-fast hover-soft"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)', color: 'var(--ink-2)' }}
            >
              <BookOpen size={13} strokeWidth={1.6} />
              <span>能力与记忆</span>
            </button>
            <button
              type="button"
              onClick={() => onOpenPreferences('models')}
              title="设置与用量 (⌘,)"
              className="flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-[10px] t-xs font-medium border tr-fast hover-soft"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)', color: 'var(--ink-2)' }}
            >
              <Settings size={13} strokeWidth={1.6} />
              <span>设置与用量</span>
            </button>
          </div>

          <div className="flex items-center justify-between px-1">
            <button
              type="button"
              onClick={onToggleLiveLog}
              title={liveLogVisible ? '隐藏底部实时日志条' : '点击展开底部实时日志条 (LIVE LOG)'}
              aria-label="切换实时日志条"
              className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-full hover-soft text-[11px] tr-fast"
              style={{ color: liveLogVisible ? 'var(--brand)' : 'var(--ink-3)' }}
            >
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ background: sseConnected ? 'var(--ok)' : 'var(--warn)' }}
              />
              <span>{sseConnected ? '实时在线' : '连接中断'}</span>
            </button>
            <span className="text-[11px] t-mono" style={{ color: 'var(--ink-3)' }}>⌘, 设置</span>
          </div>
        </div>
      </div>
    </aside>
  );
};
