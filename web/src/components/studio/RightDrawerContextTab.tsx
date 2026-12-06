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
  const audit = detail?.audit ?? [];
  const taskAndHistory = snapshot?.sections?.taskAndHistory || snapshot?.taskBrief || '';
  const hasAgentsMd = /AGENTS(?:\.override)?\.md|CLAUDE\.md/i.test(taskAndHistory);
  const isTainted = Boolean(
    detail?.runs?.some((r) => (r as { tainted?: boolean }).tainted)
    || audit.some((a) => /tainted/i.test(a.summary)),
  );

  return (
    <div className="space-y-3">
      <div className="studio-card p-3 flex flex-wrap items-center gap-2 t-xs">
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full studio-well" style={{ color: 'var(--ink-2)' }}>
          <FolderGit2 size={12} />
          <span>项目：{project ? project.name : '未绑定项目'}</span>
        </span>
        <span className="px-2 py-0.5 rounded-full studio-well t-mono" style={{ color: 'var(--ink-3)' }}>
          状态：{task.status}
        </span>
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
