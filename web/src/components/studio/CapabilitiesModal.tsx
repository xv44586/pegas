import React, { Suspense, lazy, useState } from 'react';
import { BookOpen, CalendarClock, Plug, Sparkles, X } from 'lucide-react';
import type { Project } from '@pegas/contracts';
import { CapabilitiesMcpTab } from './CapabilitiesMcpTab.js';
import { CapabilitiesSkillsTab } from './CapabilitiesSkillsTab.js';
import { ScheduleManagement } from './ScheduleManagement.js';
import { StudioDialog } from './StudioDialog.js';

const KnowledgePage = lazy(() => import('../../pages/KnowledgePage.js').then((m) => ({ default: m.KnowledgePage })));

export type CapabilitiesTab = 'memory' | 'skills' | 'mcp' | 'schedules';

export interface CapabilitiesModalProps {
  open: boolean;
  projects: Project[];
  schedulesVersion?: number;
  initialTab?: CapabilitiesTab;
  onClose: () => void;
  onRefresh: () => void;
  onOpenTask: (taskId: string) => void;
}

const TABS: Array<{ id: CapabilitiesTab; label: string; icon: React.ComponentType<{ size?: number; strokeWidth?: number }> }> = [
  { id: 'schedules', label: '定时任务', icon: CalendarClock },
  { id: 'memory', label: '记忆与项目', icon: BookOpen },
  { id: 'skills', label: 'Skills', icon: Sparkles },
  { id: 'mcp', label: 'MCP 与工具', icon: Plug },
];

export const CapabilitiesModal: React.FC<CapabilitiesModalProps> = ({
  open,
  projects,
  initialTab = 'memory',
  schedulesVersion,
  onClose,
  onRefresh,
  onOpenTask,
}) => {
  const [tab, setTab] = useState<CapabilitiesTab>(initialTab);

  return (
    <StudioDialog open={open} onClose={onClose} ariaLabel="能力与记忆" maxWidthClass="w-[min(920px,calc(100vw-24px))]">
      <div className="flex flex-col h-[min(82vh,760px)]">
        <div className="px-5 py-3 border-b flex flex-wrap items-center justify-between gap-3 shrink-0" style={{ borderColor: 'var(--border)' }}>
          <div className="flex flex-wrap items-center gap-3 min-w-0">
            <h2 className="t-body font-semibold m-0 shrink-0" style={{ color: 'var(--ink)' }}>能力与记忆</h2>
            <div className="inline-flex items-center gap-1 p-0.5 rounded-[10px]" style={{ background: 'var(--bg-soft)' }} role="tablist" aria-label="能力与记忆子页">
              {TABS.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  onClick={() => setTab(id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-[8px] t-xs font-medium tr-fast"
                  style={
                    tab === id
                      ? { background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }
                      : { color: 'var(--ink-2)' }
                  }
                >
                  <Icon size={13} strokeWidth={1.7} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭能力与记忆"
            className="p-1.5 rounded-full hover-soft tr-fast shrink-0"
            style={{ color: 'var(--ink-3)' }}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-hidden">
          {tab === 'memory' && (
            <Suspense fallback={<div className="p-6 t-sm" style={{ color: 'var(--ink-3)' }}>正在加载记忆与项目…</div>}>
              <KnowledgePage
                embedded
                projects={projects}
                onRefresh={onRefresh}
                onOpenTask={(taskId) => {
                  onClose();
                  onOpenTask(taskId);
                }}
              />
            </Suspense>
          )}
          {open && tab === 'schedules' && <ScheduleManagement version={schedulesVersion} />}
          {tab === 'skills' && <CapabilitiesSkillsTab />}
          {tab === 'mcp' && <CapabilitiesMcpTab />}
        </div>
      </div>
    </StudioDialog>
  );
};
