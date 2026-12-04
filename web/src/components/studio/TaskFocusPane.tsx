import React from 'react';
import type { Project, Task } from '@pegas/contracts';
import { useTaskLiveSlice } from '../../api/live-task-store.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { TaskDetailWorkspace } from './TaskDetailWorkspace.js';

export interface TaskFocusPaneProps {
  task: Task;
  projects: Project[];
  onClose: () => void;
  onExpandModal: () => void;
  onRefresh: () => void;
}

export const TaskFocusPane: React.FC<TaskFocusPaneProps> = ({
  task,
  projects,
  onClose,
  onExpandModal,
  onRefresh,
}) => {
  const live = useTaskLiveSlice(task.id);
  return (
    <>
      <div className="fixed inset-0 z-20 bg-black/25 lg:hidden" onClick={onClose} />
      <aside
        className="fixed inset-y-0 right-0 z-30 w-full max-w-[540px] lg:static lg:z-auto lg:w-[min(520px,46%)] lg:max-w-none h-full border-l flex flex-col shrink-0"
        style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)', boxShadow: 'var(--shadow-card)' }}
        aria-label={`单事焦点面板：${cleanTaskTitle(task.title)}`}
        data-testid="task-focus-pane"
      >
        <TaskDetailWorkspace
          task={task}
          projects={projects}
          tools={live.tools}
          activity={live.activity}
          liveDelta={live.liveDelta}
          liveness={live.liveness}
          compact
          onClose={onClose}
          onExpandModal={onExpandModal}
          onRefresh={onRefresh}
        />
      </aside>
    </>
  );
};
