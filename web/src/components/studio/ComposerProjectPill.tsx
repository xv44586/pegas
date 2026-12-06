import React from 'react';
import { FolderGit2, X } from 'lucide-react';
import type { Project } from '@pegas/contracts';

export interface ComposerProjectPillProps {
  projects: Project[];
  lockedProjectId: string | null;
  onChange: (projectId: string | null) => void;
}

export const ComposerProjectPill: React.FC<ComposerProjectPillProps> = ({
  projects,
  lockedProjectId,
  onChange,
}) => {
  if (projects.length === 0) return null;
  const locked = projects.find((p) => p.id === lockedProjectId) ?? null;

  return (
    <div className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full studio-well text-xs tr-fast max-w-[180px]">
      <FolderGit2 size={12} style={{ color: locked ? 'var(--brand)' : 'var(--ink-3)' }} className="shrink-0" />
      <select
        aria-label="锁定项目工作空间"
        value={lockedProjectId ?? ''}
        onChange={(e) => onChange(e.target.value || null)}
        className="bg-transparent text-xs font-medium focus:outline-none cursor-pointer truncate max-w-[120px]"
        style={{ color: locked ? 'var(--ink)' : 'var(--ink-2)' }}
      >
        <option value="">项目：自动识别</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>@{p.name}</option>
        ))}
      </select>
      {locked && (
        <button
          type="button"
          onClick={() => onChange(null)}
          aria-label="取消项目锁定"
          className="p-0.5 rounded-full hover-soft shrink-0"
          style={{ color: 'var(--ink-3)' }}
        >
          <X size={11} />
        </button>
      )}
    </div>
  );
};
