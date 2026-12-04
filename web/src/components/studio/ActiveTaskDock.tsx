import React from 'react';
import { CornerDownRight } from 'lucide-react';
import type { Task, TaskLivenessSnapshot } from '@pegas/contracts';
import type { PendingApprovalItem } from '../../api/client.js';
import { cleanTaskTitle } from './conversation-feed.js';

export interface ActiveTaskDockProps {
  tasks: Task[];
  approvals: PendingApprovalItem[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  archivedTaskIds: Set<string>;
  selectedTaskId: string | null;
  targetTaskId: string | null;
  onOpenTask: (task: Task) => void;
  onSelectTarget: (task: Task) => void;
}

function getDockRank(task: Task, approvalTaskIds: Set<string>, liveness?: TaskLivenessSnapshot): number {
  if (approvalTaskIds.has(task.id) || task.status === 'waiting_approval' || task.status === 'waiting_continue') return 0;
  if (task.status === 'failed' || liveness?.health === 'stalled') return 1;
  if (task.status === 'running' || task.status === 'queued') return 2;
  return 3;
}

function getPillMeta(task: Task, approvalTaskIds: Set<string>, liveness?: TaskLivenessSnapshot) {
  if (approvalTaskIds.has(task.id) || task.status === 'waiting_approval' || task.status === 'waiting_continue') {
    return { short: '待拍板', dot: 'var(--warn)', text: 'var(--warn)', bg: 'var(--warn-soft)', border: 'var(--warn-border)', pulse: false };
  }
  if (task.status === 'failed' || liveness?.health === 'stalled') {
    return { short: '需介入', dot: 'var(--danger)', text: 'var(--danger)', bg: 'var(--danger-soft)', border: 'var(--danger-border)', pulse: false };
  }
  if (task.status === 'running' || task.status === 'queued') {
    return { short: task.status === 'queued' ? '排队中' : '执行中', dot: 'var(--brand)', text: 'var(--brand)', bg: 'var(--brand-soft)', border: 'var(--brand-border)', pulse: true };
  }
  return { short: '待补充', dot: 'var(--ok)', text: 'var(--ok)', bg: 'var(--ok-soft)', border: 'var(--border)', pulse: false };
}

export const ActiveTaskDock: React.FC<ActiveTaskDockProps> = ({
  tasks,
  approvals,
  livenessByTask,
  archivedTaskIds,
  selectedTaskId,
  targetTaskId,
  onOpenTask,
  onSelectTarget,
}) => {
  const approvalTaskIds = new Set(approvals.map((a) => a.taskId));
  const visibleTasks = tasks
    .filter((t) => {
      if (t.status === 'cancelled') return false;
      const needsApproval = approvalTaskIds.has(t.id) || t.status === 'waiting_approval' || t.status === 'waiting_continue';
      if (archivedTaskIds.has(t.id) && !needsApproval) return false;
      if (t.status === 'completed' && !needsApproval) return false;
      return true;
    })
    .sort((a, b) => {
      const ra = getDockRank(a, approvalTaskIds, livenessByTask[a.id]);
      const rb = getDockRank(b, approvalTaskIds, livenessByTask[b.id]);
      if (ra !== rb) return ra - rb;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, 8);

  if (visibleTasks.length === 0) return null;

  return (
    <div className="max-w-[740px] mx-auto flex items-center gap-2 overflow-x-auto clean-scroll pb-1.5" data-testid="active-task-dock">
      {visibleTasks.map((task) => {
        const meta = getPillMeta(task, approvalTaskIds, livenessByTask[task.id]);
        const isHighlighted = selectedTaskId === task.id || targetTaskId === task.id;
        const actionLabel = task.status === 'running' ? '插话' : task.status === 'clarifying' ? '答复' : '继续';
        return (
          <div
            key={task.id}
            className="inline-flex items-center rounded-full shrink-0 tr-fast"
            style={{
              background: isHighlighted ? meta.bg : 'var(--bg-surface)',
              border: `1px solid ${isHighlighted ? meta.border : 'var(--border)'}`,
              boxShadow: 'var(--shadow-pill)',
            }}
          >
            <button
              type="button"
              onClick={() => onOpenTask(task)}
              className="inline-flex items-center gap-1.5 pl-2.5 pr-2 py-1 t-xs font-medium max-w-[220px]"
              style={{ color: 'var(--ink)' }}
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${meta.pulse ? 'pulse-subtle' : ''}`}
                style={{ background: meta.dot }}
              />
              <span className="font-semibold shrink-0" style={{ color: meta.text }}>{meta.short}</span>
              <span className="truncate">{cleanTaskTitle(task.title)}</span>
            </button>
            <button
              type="button"
              onClick={() => task.status === 'clarifying' ? onOpenTask(task) : onSelectTarget(task)}
              title={task.status === 'clarifying' ? '打开澄清卡' : `定向发送给「${cleanTaskTitle(task.title)}」`}
              className="pl-1.5 pr-2.5 py-1 text-[11px] font-medium border-l rounded-r-full hover-soft inline-flex items-center gap-0.5 shrink-0 tr-fast"
              style={{
                borderColor: 'var(--border)',
                color: targetTaskId === task.id ? 'var(--brand)' : 'var(--ink-3)',
              }}
            >
              <CornerDownRight size={11} strokeWidth={1.7} />
              <span>{actionLabel}</span>
            </button>
          </div>
        );
      })}
    </div>
  );
};
