import React from 'react';
import { ArrowRight, RefreshCw, Terminal } from 'lucide-react';
import type { Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { DotMatrixLoader, formatElapsed, healthMeta } from './DotMatrixLoader.js';
import type { ActivityEntry } from './run-activity-grouping.js';
import { cleanTaskTitle, type FeedReplyRef } from './conversation-feed.js';
import { deriveLiveSlotState } from './live-slot-state.js';
import { ReplyQuoteBar } from './ReplyQuoteBar.js';

export interface RunPlanCardProps {
  task: Task;
  projectName?: string;
  started: boolean;
  tools: ToolCallItem[];
  activity?: ActivityEntry[];
  progressEvents?: TimelineEvent[];
  liveness?: TaskLivenessSnapshot;
  replyTo?: FeedReplyRef;
  focused?: boolean;
  onJumpToKey?: (targetKey: string) => void;
  onOpenArchive: () => void;
  onProbeNow?: () => void;
}

export const RunPlanCard: React.FC<RunPlanCardProps> = ({
  task,
  projectName,
  started,
  tools,
  activity = [],
  progressEvents = [],
  liveness,
  replyTo,
  focused = false,
  onJumpToKey,
  onOpenArchive,
  onProbeNow,
}) => {
  const slot = deriveLiveSlotState({ task, started, tools, activity, progressEvents, liveness });
  const workerStatus = task.status === 'queued' ? '排队中' : started ? '执行中' : '启动中';
  const hMeta = healthMeta(liveness?.health);
  const displayTitle = cleanTaskTitle(task.title);

  return (
    <article
      onClick={onOpenArchive}
      className="pl-3.5 pr-2 py-2 rounded-r-[14px] border-l-2 space-y-2 cursor-pointer tr-fast"
      style={{
        borderColor: 'var(--brand)',
        background: focused ? 'var(--bg-soft)' : 'transparent',
      }}
      data-testid="live-run-card"
    >
      {replyTo && <ReplyQuoteBar replyTo={replyTo} onJumpToKey={onJumpToKey} />}

      {/* Compact single-line header: status + clean title + quiet elapsed + detail trigger */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <DotMatrixLoader />
          <span className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>{displayTitle}</span>
          <span className="t-xs t-num shrink-0" style={{ color: 'var(--ink-3)' }}>
            {workerStatus}{liveness ? ` ${formatElapsed(liveness.elapsedSec)}` : ''}
            {slot.toolCount > 0 ? ` · ${slot.toolCount} 步` : ''}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 t-xs" style={{ color: 'var(--ink-3)' }}>
          {projectName && <span className="hidden sm:inline t-mono opacity-75">{projectName}</span>}
          {onProbeNow && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onProbeNow(); }}
              title={`Watchdog：${hMeta.label}（点击立即巡检）`}
              className="p-1 rounded hover-soft tr-fast"
              style={{ color: 'var(--ink-3)' }}
            >
              <RefreshCw size={12} strokeWidth={1.6} />
            </button>
          )}
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onOpenArchive(); }}
            className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full hover-soft tr-fast"
            style={{ color: focused ? 'var(--brand)' : 'var(--ink-2)' }}
          >
            <span>详情</span>
            <ArrowRight size={12} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      {/* Slot 1: Narrative text (replaces creating/thinking placeholder in-place) */}
      {slot.stage === 'narrating' && slot.narrative ? (
        <div
          className="t-body whitespace-pre-wrap break-words line-clamp-4"
          style={{ color: 'var(--ink)' }}
        >
          {slot.narrative}
        </div>
      ) : (
        <div className="t-body pulse-subtle" style={{ color: 'var(--ink-3)' }}>
          {slot.placeholder}
        </div>
      )}

      {/* Slot 2: Ephemeral single-line live footer (in-place tool call or quiet "正在思考") */}
      {slot.footerKind === 'tool' && slot.footerText && (
        <div className="flex items-center gap-1.5 min-w-0 t-sm" style={{ color: 'var(--ink-3)' }}>
          <Terminal size={13} strokeWidth={1.7} className="shrink-0 opacity-80" />
          <span className="truncate t-mono">{slot.footerText}</span>
        </div>
      )}
      {slot.footerKind === 'thinking' && slot.footerText && (
        <div className="t-sm pulse-subtle" style={{ color: 'var(--ink-3)' }}>
          {slot.footerText}
        </div>
      )}
    </article>
  );
};
