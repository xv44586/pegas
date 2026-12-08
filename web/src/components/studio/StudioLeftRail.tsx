import React, { useMemo, useState } from 'react';
import { BookOpen, CalendarClock, ChevronDown, ChevronRight, PanelLeft, Settings } from 'lucide-react';
import { deriveTaskUiState, PEGAS_VERSION, type TaskUiContext, type Task, type TaskLivenessSnapshot } from '@pegas/contracts';
import { TaskUiIndicator } from './TaskUiIndicator.js';
import { PegasAvatar } from '../PegasAvatar.js';
import { cleanTaskTitle } from './conversation-feed.js';
import type { PrefSection } from './PreferencesModal.js';
import { groupTasksForRail } from './task-filter.js';


export interface StudioLeftRailProps {
  tasks: Task[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  focusedTaskId: string | null;
  emergency?: TaskUiContext['emergency'];
  onOpenSchedules: () => void;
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

export const StudioLeftRail: React.FC<StudioLeftRailProps> = ({
  tasks,
  livenessByTask,
  focusedTaskId,
  emergency, onOpenSchedules,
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
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const groups = useMemo(() => groupTasksForRail(tasks, livenessByTask, new Date(), emergency), [tasks, livenessByTask, emergency]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderTaskRow = (t: Task) => {
    const active = focusedTaskId === t.id;
    const title = cleanTaskTitle(t.title);
    const projection = deriveTaskUiState(t, { liveness: livenessByTask[t.id], emergency });
    const timeText = formatRelativeTime(t.updatedAt ?? t.createdAt);
    return (
      <button
        key={t.id}
        type="button"
        title={title + ' · ' + projection.description}
        onClick={() => onOpenTask(t)}
        className="w-full text-left px-2.5 py-2 rounded-[10px] tr-fast hover-soft"
        style={active ? { background: 'var(--bg-surface)', boxShadow: 'var(--shadow-btn-secondary)' } : undefined}
      >
        <div className="flex items-center justify-between gap-2 min-w-0">
          <TaskUiIndicator projection={projection} />
          <span className="flex-1 min-w-0 truncate t-xs font-medium" style={{ color: 'var(--ink)' }}>
            {title}
          </span>
          <time className="shrink-0 text-[10px] t-num" style={{ color: 'var(--ink-3)' }}>{timeText}</time>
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
          aria-expanded={!isCollapsed}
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

        <nav className="flex-1 overflow-y-auto clean-scroll px-2 pb-2 space-y-2.5" aria-label="任务列表">
              {renderGroup('decide', '卡住了', groups.decide)}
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
              ) : null}
        </nav>

        <div className="px-2.5 py-2.5 border-t space-y-2 shrink-0" style={{ borderColor: 'var(--border)' }}>
          <button type="button" className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover-soft t-xs" onClick={onOpenSchedules}>
            <CalendarClock size={14} />定时任务
          </button>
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
