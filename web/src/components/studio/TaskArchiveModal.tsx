import React from 'react';
import type { Project, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { StudioDialog } from './StudioDialog.js';
import { TaskDetailWorkspace } from './TaskDetailWorkspace.js';

export interface TaskArchiveModalProps {
  task: Task | null;
  projects: Project[];
  tools: ToolCallItem[];
  liveDelta: string;
  liveness?: TaskLivenessSnapshot;
  onClose: () => void;
  onRefresh: () => void;
}

export const TaskArchiveModal: React.FC<TaskArchiveModalProps> = ({
  task,
  projects,
  tools,
  liveDelta,
  liveness,
  onClose,
  onRefresh,
}) => {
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
        tools={tools}
        liveDelta={liveDelta}
        liveness={liveness}
        onClose={onClose}
        onRefresh={onRefresh}
      />
    </StudioDialog>
  );
};
