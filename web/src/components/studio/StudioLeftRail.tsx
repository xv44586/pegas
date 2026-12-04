import React from 'react';
import { ArrowRight, BookOpen, CheckSquare, Inbox, MessageSquare, Moon, PanelLeft, RefreshCw, Settings, Sun } from 'lucide-react';
import { PEGAS_VERSION } from '@pegas/contracts';
import type { PrefSection } from './PreferencesModal.js';

export type CoreView = 'chat' | 'inbox' | 'tasks' | 'desk' | 'knowledge';

export interface StudioLeftRailProps {
  view: CoreView;
  focused: boolean;
  railCollapsed: boolean;
  inboxBadgeCount: number;
  inboxHasAction: boolean;
  pendingTaskCount: number;
  tasksHasWarn: boolean;
  deskCount: number;
  routingV3?: boolean;
  resolvedTheme: 'light' | 'dark';
  onCollapseRail: () => void;
  onSelectView: (next: CoreView) => void;
  onOpenPreferences: (sec: PrefSection) => void;
  onToggleTheme: () => void;
}

export const StudioLeftRail: React.FC<StudioLeftRailProps> = ({
  view,
  focused,
  railCollapsed,
  inboxBadgeCount,
  inboxHasAction,
  pendingTaskCount,
  tasksHasWarn,
  deskCount,
  routingV3 = false,
  resolvedTheme,
  onCollapseRail,
  onSelectView,
  onOpenPreferences,
  onToggleTheme,
}) => (
  <aside
    className={`studio-rail border-r flex flex-col tr-rail select-none ${railCollapsed ? 'collapsed' : ''}`}
    style={{ background: 'var(--bg-rail)', borderColor: 'var(--border)' }}
  >
    <div className="w-[204px] md:w-[204px] h-full flex flex-col">
      <div className="h-14 px-3.5 flex items-center justify-between shrink-0">
        <button
          type="button"
          onClick={() => onSelectView('chat')}
          className="flex items-center gap-2 px-1.5 py-1 rounded-[10px] hover-soft tr-fast"
        >
          <span
            className="w-6 h-6 rounded-[8px] flex items-center justify-center shrink-0"
            style={{ background: 'var(--brand)', color: '#FFFFFF' }}
          >
            <ArrowRight size={13} strokeWidth={2.4} />
          </span>
          <span className="font-semibold text-[15px] tracking-tight" style={{ color: 'var(--ink)' }}>Pegas</span>
          <span className="text-[10px] t-mono px-1.5 py-0.5 rounded-full" style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}>
            v{PEGAS_VERSION}
          </span>
        </button>
        <button
          type="button"
          onClick={onCollapseRail}
          title="收起侧栏进入禅模式 (⌘\)"
          aria-label="收起侧栏"
          className="p-1.5 rounded-[10px] hover-soft tr-fast"
          style={{ color: 'var(--ink-3)' }}
        >
          <PanelLeft size={16} strokeWidth={1.6} />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto clean-scroll px-2.5 pt-1 space-y-0.5" aria-label="主导航">
        {([
          ['chat', '对话', MessageSquare, 0],
          ['inbox', '收件箱', Inbox, inboxBadgeCount],
          ['tasks', '任务', CheckSquare, pendingTaskCount],
          ['desk', '书桌', RefreshCw, deskCount],
        ] as const).filter(([id]) => !routingV3 || id !== 'desk').map(([id, label, Icon, count]) => {
          const active = !focused && view === id;
          const isWarnBadge = (id === 'inbox' && inboxHasAction) || (id === 'tasks' && tasksHasWarn);
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelectView(id)}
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
          onClick={() => onSelectView('knowledge')}
          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-[12px] t-sm font-medium tr-fast hover-soft"
          style={
            !focused && view === 'knowledge'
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
            onClick={() => onOpenPreferences('appearance')}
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
            onClick={onToggleTheme}
            title={`切换浅色/暗色（当前：${resolvedTheme === 'dark' ? '暗色' : '浅色'}）`}
            aria-label="切换外观主题"
            className="p-2 rounded-[12px] hover-soft tr-fast shrink-0"
            style={{ color: 'var(--ink-2)' }}
          >
            {resolvedTheme === 'dark' ? <Sun size={16} strokeWidth={1.6} /> : <Moon size={16} strokeWidth={1.6} />}
          </button>
        </div>
      </div>
    </div>
  </aside>
);
