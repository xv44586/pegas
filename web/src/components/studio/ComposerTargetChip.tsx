import React from 'react';
import { CornerDownRight, X } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import { cleanTaskTitle } from './conversation-feed.js';

export interface ComposerTargetChipProps {
  targetTask: Task;
  steerMode: 'append' | 'steer' | 'supersede';
  hasAttachments?: boolean;
  onSteerModeChange?: (mode: 'append' | 'steer' | 'supersede') => void;
  onClearTarget?: () => void;
}

export const ComposerTargetChip: React.FC<ComposerTargetChipProps> = ({
  targetTask,
  steerMode,
  hasAttachments = false,
  onSteerModeChange,
  onClearTarget,
}) => (
  <div
    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-[12px] t-xs"
    style={{ background: 'var(--brand-soft)', border: '1px solid var(--brand-border, var(--border))' }}
    data-testid="composer-target-chip"
  >
    <div className="flex items-center gap-1.5 min-w-0">
      <CornerDownRight size={13} strokeWidth={1.8} style={{ color: 'var(--brand)' }} className="shrink-0" />
      <span className="font-semibold truncate" style={{ color: 'var(--brand)' }}>
        {targetTask.status === 'running' ? '插话至：' : '定向发送至：'}{cleanTaskTitle(targetTask.title)}
      </span>
    </div>
    <div className="flex items-center gap-1.5 shrink-0">
      {targetTask.status === 'running' && hasAttachments && (
        <span className="t-xs" style={{ color: 'var(--ink-2)' }}>含附件将按追加方式发送</span>
      )}
      {targetTask.status === 'running' && !hasAttachments && onSteerModeChange && (
        <select
          value={steerMode}
          onChange={(e) => onSteerModeChange(e.target.value as 'append' | 'steer' | 'supersede')}
          aria-label="运行中跟进模式"
          className="t-xs rounded-md px-1.5 py-0.5 focus:outline-none"
          style={{ background: 'var(--bg-surface)', color: 'var(--ink)', border: '1px solid var(--border)' }}
        >
          <option value="append">本轮完接续</option>
          <option value="steer">立刻插话</option>
          <option value="supersede">中止重跑</option>
        </select>
      )}
      {onClearTarget && (
        <button
          type="button"
          onClick={onClearTarget}
          aria-label="取消定向绑定"
          className="p-0.5 rounded-full hover-soft"
          style={{ color: 'var(--ink-3)' }}
        >
          <X size={13} strokeWidth={1.7} />
        </button>
      )}
    </div>
  </div>
);
