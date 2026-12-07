import React, { useState } from 'react';
import { ArrowRight, ChevronLeft, ChevronRight, RotateCcw, ChevronDown, ChevronUp } from 'lucide-react';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { pegasApi } from '../../api/client.js';
import { MarkdownView } from '../MarkdownView.js';
import { InboxDeliveryContent } from './InboxDeliveryContent.js';
import { PegasAvatar } from '../PegasAvatar.js';
import { cleanTaskTitle, type FeedReplyRef } from './conversation-feed.js';
import { ReplyQuoteBar } from './ReplyQuoteBar.js';
import { CompletedActivityDisclosure } from './RunActivityStream.js';

export { UserMessageBubble } from './UserMessageBubble.js';

interface DeliveryVersionCardProps {
  deliveries: TimelineEvent[];
  pinnedEvent?: TimelineEvent;
  roundInfo?: { index: number; total: number };
  progressEvents?: TimelineEvent[];
  task?: Task;
  projectName?: string;
  replyTo?: FeedReplyRef;
  focused?: boolean;
  muted?: boolean;
  onJumpToKey?: (targetKey: string) => void;
  onOpenTask: (task: Task) => void;
  onRefresh: () => void;
}

export const DeliveryVersionCard: React.FC<DeliveryVersionCardProps> = ({
  deliveries,
  pinnedEvent,
  roundInfo,
  progressEvents = [],
  task,
  projectName,
  replyTo,
  focused = false,
  muted = false,
  onJumpToKey,
  onOpenTask,
  onRefresh,
}) => {
  const [idxOffset, setIdxOffset] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);

  const activeIdx = idxOffset === null ? deliveries.length - 1 : Math.max(0, Math.min(idxOffset, deliveries.length - 1));
  const ev = pinnedEvent && muted ? pinnedEvent : deliveries[activeIdx]!;
  const long = ev.content.length > 260 || ev.content.split('\n').length > 6;
  const isBlocked = /^BLOCKED\b/i.test(ev.content.trim());
  const roundProgress = progressEvents.filter((p) => !ev.runId || !p.runId || p.runId === ev.runId);
  const evMeta = (ev.metadata ?? {}) as { durationMs?: number | null; toolCount?: number | null };
  const displayTitle = task ? cleanTaskTitle(task.title) : '任务交付完成';
  const checks = ev.metadata?.turnChecks as { status?: string; flaggedCount?: number; checks?: Array<{ message: string }> } | undefined;
  const flaggedCount = checks?.status === 'pass' ? 0 : checks?.flaggedCount ?? 0;
  const receipt = ev.metadata?.usageReceipt as { line?: string } | undefined;

  // Prior completed round in a multi-turn task: render compact 1-2 line completed summary in place.
  if (muted) {
    const summaryLine = ev.content.replace(/\s+/g, ' ').trim().slice(0, 110);
    return (
      <article
        onClick={task ? () => onOpenTask(task) : undefined}
        className={`pl-3.5 pr-2.5 py-2 rounded-[12px] space-y-1 tr-fast ${task ? 'cursor-pointer hover-soft' : ''}`}
        style={{ background: focused ? 'var(--bg-soft)' : 'transparent' }}
        data-testid="historical-delivery-card"
      >
        <div className="flex items-center justify-between gap-2 t-xs">
          <div className="flex items-center gap-1.5 min-w-0">
            <span style={{ color: 'var(--ok)' }}>✓</span>
            <span className="font-medium truncate" style={{ color: 'var(--ink-2)' }}>{displayTitle}</span>
            {roundInfo && (
              <span className="shrink-0" style={{ color: 'var(--ink-3)' }}>· 第 {roundInfo.index} 轮已完成</span>
            )}
          </div>
          {task && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onOpenTask(task); }}
              className="inline-flex items-center gap-0.5 shrink-0 hover:underline"
              style={{ color: 'var(--ink-3)' }}
            >
              <span>查看报告</span>
              <ArrowRight size={11} strokeWidth={1.6} />
            </button>
          )}
        </div>
        <div className="t-xs truncate" style={{ color: 'var(--ink-3)' }}>
          {summaryLine}{ev.content.length > 110 ? '…' : ''}
        </div>
      </article>
    );
  }

  return (
    <article
      onClick={task ? () => onOpenTask(task) : undefined}
      className={`pl-4 pr-2 py-2 rounded-[14px] space-y-2 tr-fast ${task ? 'cursor-pointer' : ''}`}
      style={{ background: focused ? 'var(--bg-soft)' : 'transparent' }}
      data-testid="delivery-version-card"
    >
      {replyTo && <ReplyQuoteBar replyTo={replyTo} onJumpToKey={onJumpToKey} />}
      <div className="flex items-center gap-2">
        <PegasAvatar size={20} />
        <span className="t-xs font-semibold" style={{ color: 'var(--ink)' }}>Pegas</span>
        {Number.isFinite(Date.parse(ev.createdAt)) && (
          <span className="t-xs t-num" style={{ color: 'var(--ink-3)' }}>
            {new Date(ev.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
          </span>
        )}
      </div>

      {/* Compact task identity header */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ background: muted ? 'var(--ink-3)' : isBlocked ? 'var(--warn)' : 'var(--ok)' }}
          />
          <span className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>
            {displayTitle}
          </span>
          {deliveries.length > 1 && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full studio-well t-xs t-num shrink-0"
              style={{ color: 'var(--ink-2)' }}
            >
              <button type="button" onClick={() => setIdxOffset(Math.max(0, activeIdx - 1))} disabled={activeIdx === 0} aria-label="查看上一轮结果">
                <ChevronLeft size={12} strokeWidth={1.6} />
              </button>
              <span>第 {activeIdx + 1}/{deliveries.length} 轮</span>
              <button type="button" onClick={() => setIdxOffset(Math.min(deliveries.length - 1, activeIdx + 1))} disabled={activeIdx === deliveries.length - 1} aria-label="查看下一轮结果">
                <ChevronRight size={12} strokeWidth={1.6} />
              </button>
            </div>
          )}
          {task && projectName && (
            <span className="hidden sm:inline t-xs t-mono shrink-0" style={{ color: 'var(--ink-3)' }}>
              {projectName}
            </span>
          )}
        </div>
        {task && (
          <div className="flex items-center gap-2 shrink-0 t-xs" style={{ color: 'var(--ink-3)' }}>
            {!task.mergedAt && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void pegasApi.reopenTask(task.id, undefined, undefined, undefined, { mode: 'retry_sibling', baseRunId: ev.runId ?? undefined }).then(onRefresh, onRefresh);
                }}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full hover-soft tr-fast"
                style={{ color: 'var(--ink-3)' }}
              >
                <RotateCcw size={11} strokeWidth={1.6} />
                <span>重跑</span>
              </button>
            )}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onOpenTask(task); }}
              className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full hover-soft tr-fast"
              style={{ color: focused ? 'var(--brand)' : 'var(--ink-2)' }}
            >
              <span>详情</span>
              <ArrowRight size={12} strokeWidth={1.6} />
            </button>
          </div>
        )}
      </div>

      {/* Level 0: Subtle elapsed time disclosure -> expands L1..L3 */}
      <div onClick={(e) => e.stopPropagation()}>
        <CompletedActivityDisclosure
          key={ev.runId ?? ev.id}
          taskId={ev.taskId}
          runId={ev.runId}
          durationMs={evMeta.durationMs}
          toolCount={evMeta.toolCount}
          progressNotes={roundProgress.map((p) => p.content)}
        />
      </div>

      {/* Concise delivery preview in main channel */}
      <div className={!expanded && long ? 'max-h-36 overflow-hidden relative' : ''}>
        <InboxDeliveryContent
          text={ev.content}
          eventId={ev.kind === 'delivery_card' && (!task?.activeRunId || task.activeRunId === ev.runId) ? ev.id : undefined}
        />
      </div>
      {long && (
        <div className="flex items-center gap-3 t-xs" onClick={(e) => e.stopPropagation()}>
          <button type="button" onClick={() => setExpanded((p) => !p)} className="font-medium hover:underline" style={{ color: 'var(--ink-2)' }}>
            {expanded ? '收起摘要' : '展开全文'}
          </button>
          {task && !expanded && (
            <button type="button" onClick={() => onOpenTask(task)} className="font-medium hover:underline" style={{ color: 'var(--brand)' }}>
              在右侧查看完整报告 →
            </button>
          )}
        </div>
      )}
      {(flaggedCount > 0 || receipt?.line) && (
        <div className="pt-0.5 flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
          {flaggedCount > 0 && (
            <span title={checks?.checks?.map((check) => check.message).join(' | ')} className="px-2 py-0.5 rounded-full t-xs font-medium"
              style={{ background: 'var(--amber-bg, rgba(245,158,11,0.12))', color: 'var(--amber, #b45309)' }}>
              ⚠ {flaggedCount} 项自检提醒
            </span>
          )}
          {receipt?.line && <span className="t-xs t-mono" style={{ color: 'var(--ink-3)' }}>{receipt.line}</span>}
        </div>
      )}
    </article>
  );
};

export const LiveProgressPanel: React.FC<{ progressEvents: TimelineEvent[]; activeRunId: string | null }> = ({
  progressEvents, activeRunId,
}) => {
  const matched = progressEvents.filter((p) => !activeRunId || !p.runId || p.runId === activeRunId);
  const latest = matched[matched.length - 1];
  if (!latest) return null;
  return (
    <div className="rounded-[14px] border px-4 py-3 space-y-1.5" style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)' }}>
      <div className="t-sm font-semibold" style={{ color: 'var(--ink-2)' }}>阶段进展汇报</div>
      <div className="max-h-56 overflow-y-auto clean-scroll">
        <MarkdownView text={latest.content} />
      </div>
    </div>
  );
};

export const StandaloneProgressCard: React.FC<{
  event: TimelineEvent;
  task?: Task;
  projectName?: string;
  replyTo?: FeedReplyRef;
  focused?: boolean;
  muted?: boolean;
  onJumpToKey?: (targetKey: string) => void;
  onOpenTask: (task: Task) => void;
}> = ({ event, task, projectName, replyTo, focused = false, muted = false, onJumpToKey, onOpenTask }) => {
  const rawTitle = task?.title ?? (typeof event.metadata?.title === 'string' ? event.metadata.title : '后台任务');
  const title = cleanTaskTitle(rawTitle);
  return (
    <article
      onClick={task ? () => onOpenTask(task) : undefined}
      className={`px-3.5 py-2 rounded-[14px] border space-y-2 tr-fast ${task ? 'cursor-pointer' : ''} ${muted ? 'opacity-70' : ''}`}
      style={{
        borderColor: 'var(--border)',
        background: focused ? 'var(--bg-soft)' : 'transparent',
      }}
    >
      {replyTo && <ReplyQuoteBar replyTo={replyTo} onJumpToKey={onJumpToKey} />}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-2 h-2 rounded-full shrink-0" style={{ background: muted ? 'var(--ink-3)' : 'var(--brand)' }} />
          <span className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>{title}</span>
          <span className="px-2 py-0.5 rounded-full studio-well t-xs shrink-0" style={{ color: 'var(--ink-2)' }}>阶段汇报</span>
          {task && projectName && (
            <span className="hidden sm:inline t-xs t-mono shrink-0" style={{ color: 'var(--ink-3)' }}>
              {projectName}
            </span>
          )}
        </div>
        {task && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onOpenTask(task); }}
            className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full t-xs hover-soft tr-fast shrink-0"
            style={{ color: focused ? 'var(--brand)' : 'var(--ink-2)' }}
          >
            <span>详情</span>
            <ArrowRight size={12} strokeWidth={1.6} />
          </button>
        )}
      </div>
      <div className="max-h-36 overflow-hidden">
        <MarkdownView text={event.content} />
      </div>
    </article>
  );
};

export const PriorDeliveryCollapse: React.FC<{ deliveries: TimelineEvent[] }> = ({ deliveries }) => {
  const [open, setOpen] = useState(false);
  if (deliveries.length === 0) return null;
  const latest = deliveries[deliveries.length - 1]!;
  return (
    <div className="rounded-[14px] border px-3.5 py-2 space-y-2" style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)' }}>
      <button
        type="button"
        onClick={() => setOpen((p) => !p)}
        className="w-full flex items-center justify-between t-sm font-medium"
        style={{ color: 'var(--ink-2)' }}
      >
        <span>查看上轮结果（已有 {deliveries.length} 轮交付）</span>
        {open ? <ChevronUp size={14} strokeWidth={1.6} /> : <ChevronDown size={14} strokeWidth={1.6} />}
      </button>
      {open && (
        <div className="pt-1 border-t max-h-48 overflow-y-auto clean-scroll" style={{ borderColor: 'var(--border)' }}>
          <MarkdownView text={latest.content} />
        </div>
      )}
    </div>
  );
};
