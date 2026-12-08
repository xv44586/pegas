import React, { useContext } from 'react';
import { deriveTaskUiState, type Task, type TaskLivenessSnapshot } from '@pegas/contracts';
import { EmergencyContext } from '../../hooks/useEmergencyStatus.js';
import { PegasAvatar } from '../PegasAvatar.js';
import { TaskUiIndicator } from './TaskUiIndicator.js';

export function LiveConversationAnchor({ task, liveness, onOpenTask, onSteerTask, onFocusPending }: {
  task: Task; liveness?: TaskLivenessSnapshot; onOpenTask: (task: Task) => void;
  onSteerTask: (task: Task) => void; onFocusPending?: (id: string) => void;
}) {
  const emergency = useContext(EmergencyContext);
  const p = deriveTaskUiState(task, { liveness, emergency });
  const inline = p.state === 'blocked' && onFocusPending;
  return <div className="flex min-w-0 items-center gap-2 t-xs">
    <PegasAvatar size={20} />
    <button type="button" onClick={() => inline ? onFocusPending(task.id) : onOpenTask(task)}
      className="flex items-center gap-1.5 min-w-0 text-left">
      <TaskUiIndicator projection={p} /><span className="truncate">{task.title} · {p.label} · {p.description}</span>
      <span className="shrink-0">{inline ? '下方处理 ↓' : '看 Session →'}</span>
    </button>
    {task.status === 'running' && <button type="button" onClick={() => onSteerTask(task)} className="shrink-0 underline">插话干预</button>}
  </div>;
}
