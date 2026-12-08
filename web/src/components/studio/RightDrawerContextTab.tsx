import React from 'react';
import { FolderGit2, ShieldAlert } from 'lucide-react';
import type { Project, Task } from '@pegas/contracts';
import type { TaskDetailPayload } from '../../api/client.js';
import { ContextInspector } from '../ContextInspector.js';

export interface RightDrawerContextTabProps {
  task: Task;
  project?: Project;
  detail: TaskDetailPayload | null;
}

export const RightDrawerContextTab: React.FC<RightDrawerContextTabProps> = ({
  task,
  project,
  detail,
}) => {
  const snapshot = detail?.contextSnapshot;
  const audit = detail?.audit.filter(row => row.runId === task.activeRunId) ?? [];
  const taskAndHistory = snapshot?.sections?.taskAndHistory || snapshot?.taskBrief || '';
  const hasAgentsMd = Boolean(snapshot?.sections?.projectInstructions) || /AGENTS(?:\.override)?\.md|CLAUDE\.md/i.test(taskAndHistory);
  const isTainted = Boolean(
    detail?.runs?.some((r) => (r as { tainted?: boolean }).tainted)
    || audit.some((a) => /tainted/i.test(a.summary)),
  );

  const tempDir = task.workspaceMode?.kind === 'directory' ? task.workspaceMode.targetPath : null;
  const tempDirLabel = tempDir ? (tempDir.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) ?? tempDir) : null;

  return (
    <div className="space-y-3">
      <div className="studio-card p-3 flex flex-wrap items-center gap-2 t-xs">
        <span
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full studio-well"
          style={{ color: 'var(--ink-2)' }}
          title={tempDir ?? undefined}
        >
          <FolderGit2 size={12} />
          <span>{project ? `项目：${project.name}` : tempDirLabel ? `临时目录：${tempDirLabel}` : '项目：未绑定项目'}</span>
        </span>
        {tempDir && !project && (
          <span className="px-2 py-0.5 rounded-full" style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}>
            非 Git · 写前审批与快照
          </span>
        )}
        {hasAgentsMd && (
          <span className="px-2 py-0.5 rounded-full" style={{ background: 'var(--ok-soft)', color: 'var(--ok)' }}>
            已级联注入 AGENTS.md
          </span>
        )}
        {isTainted && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full" style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}>
            <ShieldAlert size={11} />
            <span>含外部不可信内容 (tainted)</span>
          </span>
        )}
      </div>

      <ContextInspector snapshot={snapshot} audit={audit} />
    </div>
  );
};
