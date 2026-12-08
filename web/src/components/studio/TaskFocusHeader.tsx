import React from 'react';
import { Archive, ArchiveRestore, BellRing, FileDiff, FolderOpen, Maximize2, Minimize2, PanelRight } from 'lucide-react';
import type { Project, Task } from '@pegas/contracts';
import type { PendingApprovalItem } from '../../api/client.js';
import { TaskUiIndicator, type TaskProjection } from './TaskUiIndicator.js';
import { cleanTaskTitle } from './conversation-feed.js';

export interface TaskFocusHeaderProps {
  task: Task;
  projection?: TaskProjection;
  hasChanges?: boolean;
  onJumpToPending?: () => void;
  project?: Project;
  archived: boolean;
  routingV3: boolean;
  expanded: boolean;
  drawerOpen: boolean;
  cumulativeFileCount: number;
  otherApprovals: PendingApprovalItem[];
  backLabel: string;
  onBack: () => void;
  onToggleExpand?: () => void;
  onToggleDrawer: () => void;
  onOpenOtherTask: (taskId: string) => void;
  onOpenArchive?: (task: Task) => void;
  onToggleArchive: (taskId: string) => void;
}

export const TaskFocusHeader: React.FC<TaskFocusHeaderProps> = ({
  task, projection, hasChanges = true, onJumpToPending, project, archived, routingV3, expanded, drawerOpen, cumulativeFileCount,
  otherApprovals, backLabel, onBack, onToggleExpand, onToggleDrawer,
  onOpenOtherTask, onOpenArchive, onToggleArchive,
}) => (
  <div
    className="shrink-0 h-10 px-3 sm:px-4 flex items-center justify-between gap-2"
    style={{ background: 'var(--bg)' }}
  >
    <div className="flex items-center gap-2 min-w-0 flex-1">
      <button
        type="button"
        onClick={onBack}
        className="p-1.5 rounded-[8px] hover-soft tr-fast shrink-0"
        style={{ color: 'var(--ink-2)' }}
        title={`${backLabel} (Esc)`}
        aria-label={backLabel}
      >
        <PanelRight size={15} strokeWidth={1.7} />
      </button>
      {projection && (onJumpToPending ? <button type="button" onClick={onJumpToPending} aria-label="查看当前卡点">
        <TaskUiIndicator projection={projection} />
      </button> : <TaskUiIndicator projection={projection} />)}
      <h1 className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>{cleanTaskTitle(task.title)}</h1>
      {project && (
        <span className="hidden xl:inline-flex px-2 py-0.5 rounded-full t-xs shrink-0" style={{ background: 'var(--bg-soft)', color: 'var(--ink-2)' }}>
          {project.name}
        </span>
      )}
    </div>

    <div className="flex items-center gap-0.5 shrink-0">
      {otherApprovals.length > 0 && (
        <button
          type="button"
          onClick={() => onOpenOtherTask(otherApprovals[0]!.taskId)}
          className="inline-flex items-center gap-1 px-2 py-1 mr-1 rounded-full t-xs font-medium tr-fast"
          style={{ background: 'var(--warn-soft)', color: 'var(--warn)', border: '1px solid var(--warn-border)' }}
          title={`另有 ${otherApprovals.length} 项待拍板`}
        >
          <BellRing size={12} strokeWidth={2} />
          <span className="t-num">{otherApprovals.length}</span>
        </button>
      )}
      {onToggleExpand && (
        <button
          type="button"
          onClick={onToggleExpand}
          title={expanded ? '回到分栏 (Esc)' : '展开聚焦占满主区'}
          aria-label={expanded ? '回到分栏' : '展开聚焦'}
          className="p-1.5 rounded-[8px] hover-soft tr-fast"
          style={{ color: 'var(--ink-2)' }}
        >
          {expanded ? <Minimize2 size={14} strokeWidth={1.7} /> : <Maximize2 size={14} strokeWidth={1.7} />}
        </button>
      )}
      {hasChanges && <button
        type="button"
        onClick={onToggleDrawer}
        title={routingV3 ? '累计改动' : `累计改动 (${cumulativeFileCount})`}
        aria-label={routingV3 ? '累计改动' : `累计改动 (${cumulativeFileCount})`}
        aria-expanded={drawerOpen}
        className="p-1.5 rounded-[8px] hover-soft tr-fast inline-flex items-center gap-1"
        style={{ color: drawerOpen ? 'var(--brand)' : 'var(--ink-2)', background: drawerOpen ? 'var(--brand-soft)' : undefined }}
      >
        <FileDiff size={14} strokeWidth={1.7} />
        {!routingV3 && cumulativeFileCount > 0 && <span className="t-xs t-num">{cumulativeFileCount}</span>}
      </button>}
      {onOpenArchive && (
        <button
          type="button"
          onClick={() => onOpenArchive(task)}
          title="完整档案（冻结上下文、审计日志、Run 谱系与产物）"
          aria-label="完整档案"
          className="p-1.5 rounded-[8px] hover-soft tr-fast"
          style={{ color: 'var(--ink-2)' }}
        >
          <FolderOpen size={14} strokeWidth={1.7} />
        </button>
      )}
      <button
        type="button"
        onClick={() => onToggleArchive(task.id)}
        title={archived ? '恢复（移除归档标记）' : '归档（执行与审批继续）'}
        aria-label={archived ? '恢复' : '归档'}
        className="p-1.5 rounded-[8px] hover-soft tr-fast"
        style={{ color: 'var(--ink-2)' }}
      >
        {archived ? <ArchiveRestore size={14} strokeWidth={1.7} /> : <Archive size={14} strokeWidth={1.7} />}
      </button>
    </div>
  </div>
);
