import React from 'react';
import type { Project, Task } from '@pegas/contracts';
import { useTaskLiveSlice } from '../../api/live-task-store.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { StudioDialog } from './StudioDialog.js';
import { TaskDetailWorkspace } from './TaskDetailWorkspace.js';

export interface TaskArchiveModalProps {
  task: Task | null;
  projects: Project[];
  routingV3?: boolean;
  onClose: () => void;
  onRefresh: () => void;
}

export const TaskArchiveModal: React.FC<TaskArchiveModalProps> = ({
  task,
  projects,
  routingV3 = false,
  onClose,
  onRefresh,
}) => {
  const live = useTaskLiveSlice(task?.id ?? null);
  if (!task) return null;

  return (
    <StudioDialog
      open={Boolean(task)}
      onClose={onClose}
      ariaLabel={`单事完整档案：${cleanTaskTitle(task.title)}`}
      maxWidthClass="w-[min(960px,calc(100vw-24px))]"
    >
      <TaskDetailWorkspace
        task={task}
        projects={projects}
        showComposer={!routingV3}
        tools={live.tools}
        activity={live.activity}
        liveDelta={live.liveDelta}
        liveness={live.liveness}
        onClose={onClose}
        onRefresh={onRefresh}
      />
    </StudioDialog>
  );
};
