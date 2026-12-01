import React from 'react';
import type { Task, TaskLivenessHealth } from '@pegas/contracts';

export const DotMatrixLoader: React.FC<{ label?: string }> = ({ label = '执行中' }) => (
  <span className="dot-matrix" aria-label={label} role="status">
    <span /><span /><span />
    <span /><span /><span />
    <span /><span /><span />
  </span>
);

export function formatElapsed(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function taskStatusLabel(status: Task['status']): string {
  switch (status) {
    case 'running': return '进行中';
    case 'queued': return '排队中';
    case 'clarifying': return '待确认';
    case 'waiting_approval': return '待授权';
    case 'waiting_continue': return '待继续';
    case 'completed': return '已交付';
    case 'failed': return '执行失败';
    case 'cancelled': return '已中止';
    default: return status;
  }
}

export function healthMeta(health?: TaskLivenessHealth): { label: string; color: string } {
  if (health === 'stalled') return { label: '疑似卡死', color: 'var(--danger)' };
  if (health === 'quiet') return { label: '静默运行', color: 'var(--warn)' };
  return { label: '巡检正常', color: 'var(--ok)' };
}

export const TaskStatusDot: React.FC<{ status: Task['status']; health?: TaskLivenessHealth }> = ({ status, health }) => {
  if (status === 'running' && health !== 'stalled') {
    return <DotMatrixLoader />;
  }
  const color =
    health === 'stalled' || status === 'failed'
      ? 'var(--danger)'
      : status === 'waiting_approval' || status === 'waiting_continue' || status === 'clarifying'
        ? 'var(--warn)'
        : status === 'completed'
          ? 'var(--ok)'
          : 'var(--border-strong)';
  return <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />;
};
