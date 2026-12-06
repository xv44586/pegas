import React, { useEffect, useState } from 'react';
import { ArrowRight, CornerDownRight, RefreshCw, Terminal } from 'lucide-react';
import type { Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';
import { pegasApi } from '../../api/client.js';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { DotMatrixLoader, formatElapsed, healthMeta } from './DotMatrixLoader.js';
import { auditRowsToActivity, type ActivityEntry } from './run-activity-grouping.js';
import { cleanTaskTitle, stripInlineMarkdown, type FeedReplyRef } from './conversation-feed.js';
import { deriveLiveSlotState } from './live-slot-state.js';
import { ReplyQuoteBar } from './ReplyQuoteBar.js';

export interface RunPlanCardProps {
  task: Task;
  projectName?: string;
  started: boolean;
  tools: ToolCallItem[];
  activity?: ActivityEntry[];
  progressEvents?: TimelineEvent[];
  liveDelta?: string;
  liveness?: TaskLivenessSnapshot;
  replyTo?: FeedReplyRef;
  focused?: boolean;
  onJumpToKey?: (targetKey: string) => void;
  onOpenArchive: () => void;
  onSteer?: () => void;
  onProbeNow?: () => void;
}

export const RunPlanCard: React.FC<RunPlanCardProps> = ({
  task,
  projectName,
  started,
  tools,
  activity = [],
  progressEvents = [],
  liveDelta,
  liveness,
  replyTo,
  focused = false,
  onJumpToKey,
  onOpenArchive,
  onSteer,
  onProbeNow,
}) => {
  const [hydratedNote, setHydratedNote] = useState<string | null>(null);
  const hasLiveNote = activity.some((e) => e.kind === 'note' && e.text.trim().length > 0);

  // Hydrate latest persisted progress_note on page reload / mid-run mount so narrative is never blank.
  useEffect(() => {
    if (!started || !task.activeRunId || hasLiveNote) return;
    let cancelled = false;
    pegasApi.getTaskDetail(task.id).then((detail) => {
      if (cancelled) return;
      const entries = auditRowsToActivity(detail.audit ?? [], task.activeRunId);
      const latest = [...entries].reverse().find((e) => e.kind === 'note' && e.text.trim().length > 0);
      if (latest && latest.kind === 'note') setHydratedNote(latest.text.trim());
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [task.id, task.activeRunId, started, hasLiveNote]);

  const slot = deriveLiveSlotState({
    task,
    started,
    tools,
    activity,
    progressEvents,
    hydratedNote,
    liveDelta,
    liveness,
  });
  const hasActiveRun = task.status === 'running' && Boolean(task.activeRunId);
  const workerStatus = task.status === 'queued' ? '排队中' : hasActiveRun ? '执行中' : '启动中';
  const hMeta = healthMeta(liveness?.health);
  const displayTitle = cleanTaskTitle(task.title);
  const dedupedNotes: Array<{ id: string; text: string }> = [];
  for (const entry of activity) {
    if (entry.kind !== 'note') continue;
    const trimmed = entry.text.trim();
    if (!trimmed) continue;
    if (dedupedNotes[dedupedNotes.length - 1]?.text === trimmed) continue;
    dedupedNotes.push({ id: entry.id, text: trimmed });
  }
  const trimmedDelta = liveDelta?.trim() ?? '';
  if (trimmedDelta && dedupedNotes.length > 0 && dedupedNotes[dedupedNotes.length - 1]?.text !== trimmedDelta) {
    dedupedNotes.push({ id: 'live-delta', text: trimmedDelta });
  }
  const latestNote = dedupedNotes[dedupedNotes.length - 1]?.text;
  const rawSlotText = latestNote || (slot.stage === 'narrating' ? slot.narrative : '') || slot.placeholder || '';
  const slotText = rawSlotText ? stripInlineMarkdown(rawSlotText) : '';
  const isPlaceholder = !latestNote && !(slot.stage === 'narrating' && slot.narrative);

  return (
    <article
      onClick={onOpenArchive}
      className="rounded-[14px] border px-3.5 py-2.5 space-y-1.5 cursor-pointer tr-fast"
      style={{
        background: focused ? 'var(--bg-soft)' : 'var(--bg-surface)',
        borderColor: 'var(--border)',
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
            {workerStatus}
          </span>
          {(liveness || slot.toolCount > 0) && (
            <span className="t-xs t-num shrink-0" style={{ color: 'var(--ink-3)' }}>
              {liveness ? formatElapsed(liveness.elapsedSec) : ''}
              {slot.toolCount > 0 ? ` · ${slot.toolCount} 步` : ''}
            </span>
          )}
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
          {onSteer && hasActiveRun && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onSteer(); }}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full btn-sec font-medium"
              style={{ color: 'var(--brand)' }}
            >
              <CornerDownRight size={11} strokeWidth={1.7} />
              <span>插话干预</span>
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

      {/* Fixed-height Slot 1 (2 lines) to prevent vertical layout shift during streaming */}
      <div className="h-[2.8em] overflow-hidden t-xs leading-[1.4]">
        {slotText ? (
          <p
            className={`line-clamp-2 break-words m-0 ${isPlaceholder ? 'pulse-subtle' : ''}`}
            style={{ color: isPlaceholder ? 'var(--ink-3)' : 'var(--ink-2)' }}
          >
            {slotText}
          </p>
        ) : null}
      </div>

      {/* Fixed-height Slot 2 (1 line) so footer transitions never jump the page */}
      <div className="h-5 flex items-center min-w-0 t-xs" style={{ color: 'var(--ink-3)' }}>
        {slot.footerKind === 'tool' && slot.footerText ? (
          <div className="flex items-center gap-1.5 min-w-0">
            <Terminal size={12} strokeWidth={1.7} className="shrink-0 opacity-80" />
            <span className="truncate t-mono">{slot.footerText}</span>
          </div>
        ) : slot.footerKind === 'thinking' && slot.footerText ? (
          <span className="truncate pulse-subtle">{slot.footerText}</span>
        ) : (
          <span className="truncate opacity-60">点击查看右侧实时现场</span>
        )}
      </div>
    </article>
  );
};
