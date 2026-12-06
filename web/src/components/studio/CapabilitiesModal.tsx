import React, { Suspense, lazy } from 'react';
import { X } from 'lucide-react';
import type { Project } from '@pegas/contracts';
import { StudioDialog } from './StudioDialog.js';

const KnowledgePage = lazy(() => import('../../pages/KnowledgePage.js').then((m) => ({ default: m.KnowledgePage })));

export interface CapabilitiesModalProps {
  open: boolean;
  projects: Project[];
  onClose: () => void;
  onRefresh: () => void;
  onOpenTask: (taskId: string) => void;
}

export const CapabilitiesModal: React.FC<CapabilitiesModalProps> = ({
  open,
  projects,
  onClose,
  onRefresh,
  onOpenTask,
}) => (
  <StudioDialog open={open} onClose={onClose} ariaLabel="能力与记忆" maxWidthClass="w-[min(920px,calc(100vw-24px))]">
    <div className="flex flex-col h-[min(82vh,760px)]">
      <div className="px-5 py-3.5 border-b flex items-center justify-between shrink-0" style={{ borderColor: 'var(--border)' }}>
        <div>
          <h2 className="t-body font-semibold" style={{ color: 'var(--ink)' }}>能力与记忆</h2>
          <p className="t-xs" style={{ color: 'var(--ink-3)' }}>管理 Skills、MCP 与工具、本地项目与长期记忆</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭能力与记忆"
          className="p-1.5 rounded-full hover-soft tr-fast"
          style={{ color: 'var(--ink-3)' }}
        >
          <X size={16} strokeWidth={1.6} />
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-hidden">
        <Suspense fallback={<div className="p-6 t-sm" style={{ color: 'var(--ink-3)' }}>正在加载能力与记忆…</div>}>
          <KnowledgePage
            projects={projects}
            onRefresh={onRefresh}
            onOpenTask={(taskId) => {
              onClose();
              onOpenTask(taskId);
            }}
          />
        </Suspense>
      </div>
    </div>
  </StudioDialog>
);
