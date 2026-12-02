import React, { useState } from 'react';
import { ArrowRight, ChevronLeft, ChevronRight, Pencil, RotateCcw, Check, X, ChevronDown, ChevronUp } from 'lucide-react';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { pegasApi, type UploadedAttachment } from '../../api/client.js';
import { MarkdownView } from '../MarkdownView.js';
import { cleanTaskTitle, type FeedReplyRef } from './conversation-feed.js';
import { ReplyQuoteBar } from './ReplyQuoteBar.js';
import { RouterTracePanel, type RouterTraceData } from './RouterTracePanel.js';
import { CompletedActivityDisclosure } from './RunActivityStream.js';
import { RunFeedbackBar } from './RunFeedbackBar.js';

interface UserMessageBubbleProps {
  versions: TimelineEvent[];
  onRefresh: () => void;
}

export const UserMessageBubble: React.FC<UserMessageBubbleProps> = ({ versions, onRefresh }) => {
  const [idxOffset, setIdxOffset] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const activeIdx = idxOffset === null ? versions.length - 1 : Math.max(0, Math.min(idxOffset, versions.length - 1));
  const ev = versions[activeIdx]!;
  const meta = (ev.metadata ?? {}) as { routerTrace?: RouterTraceData; routedTo?: string; attachments?: UploadedAttachment[] };

  const startEdit = () => {
    setDraft(ev.content);
    setError('');
    setEditing(true);
  };

  const submitEdit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError('');
    try {
      await pegasApi.editMessage(ev.id, trimmed);
      setEditing(false);
      setIdxOffset(null);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col items-end gap-1.5 group">
      {editing ? (
        <div className="w-full max-w-[82%] studio-card p-3 space-y-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={3}
            className="w-full rounded-[12px] px-3 py-2 t-body resize-y outline-none"
            style={{ background: 'var(--bg-canvas)', color: 'var(--ink)', border: '1px solid var(--border)' }}
            aria-label="编辑消息内容"
          />
          {error && <div className="t-sm" style={{ color: 'var(--err)' }}>{error}</div>}
          <div className="flex items-center justify-end gap-2">
            <button type="button" onClick={() => setEditing(false)} className="px-3 py-1 btn-sec t-sm inline-flex items-center gap-1" disabled={saving}>
              <X size={13} strokeWidth={1.6} /> 取消
            </button>
            <button type="button" onClick={() => void submitEdit()} className="px-3 py-1 btn-ink t-sm inline-flex items-center gap-1" disabled={saving || !draft.trim()}>
              <Check size={13} strokeWidth={1.6} /> {saving ? '重发中…' : '保存并重发'}
            </button>
          </div>
        </div>
      ) : (
        <div
          className="max-w-[82%] rounded-[20px] rounded-br-[6px] px-4 py-2.5 t-body whitespace-pre-wrap"
          style={{ background: 'var(--bg-user)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
        >
          <div>{ev.content}</div>
          {Array.isArray(meta.attachments) && meta.attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-2">
              {meta.attachments.map((att) => (
                <span key={att.id} className="px-2.5 py-0.5 rounded-full studio-well t-sm t-mono">{att.originalName}</span>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-1.5 min-h-[22px]">
        {versions.length > 1 && (
          <div
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full studio-well t-xs t-num whitespace-nowrap"
            style={{ color: 'var(--ink-3)' }}
            title="消息编辑历史版本"
          >
            <button type="button" onClick={() => setIdxOffset(Math.max(0, activeIdx - 1))} disabled={activeIdx === 0} aria-label="上一版本">
              <ChevronLeft size={12} strokeWidth={1.6} />
            </button>
            <span>已编辑 {activeIdx + 1}/{versions.length}</span>
            <button type="button" onClick={() => setIdxOffset(Math.min(versions.length - 1, activeIdx + 1))} disabled={activeIdx === versions.length - 1} aria-label="下一版本">
              <ChevronRight size={12} strokeWidth={1.6} />
            </button>
          </div>
        )}
        {!editing && (
          <button
            type="button"
            onClick={startEdit}
            className="opacity-0 group-hover:opacity-100 focus:opacity-100 px-2 py-0.5 rounded-full t-sm inline-flex items-center gap-1 whitespace-nowrap shrink-0 hover-soft tr-fast"
            style={{ color: 'var(--ink-3)' }}
            title="编辑并重发"
          >
            <Pencil size={12} strokeWidth={1.6} />
            <span>编辑</span>
          </button>
        )}
        {meta.routerTrace && <RouterTracePanel trace={meta.routerTrace} routedTo={meta.routedTo} compact />}
      </div>
    </div>
  );
};

interface DeliveryVersionCardProps {
  deliveries: TimelineEvent[];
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
  const ev = deliveries[activeIdx]!;
  const long = ev.content.length > 260 || ev.content.split('\n').length > 6;
  const runIdForFeedback = ev.runId ?? task?.activeRunId ?? `evt:${ev.id}`;
  const isBlocked = /^BLOCKED\b/i.test(ev.content.trim());
  const roundProgress = progressEvents.filter((p) => !ev.runId || !p.runId || p.runId === ev.runId);
  const evMeta = (ev.metadata ?? {}) as { durationMs?: number | null; toolCount?: number | null };
  const displayTitle = task ? cleanTaskTitle(task.title) : '任务交付完成';

  return (
    <article
      onClick={task ? () => onOpenTask(task) : undefined}
      className={`pl-3.5 pr-2 py-2 rounded-r-[14px] border-l-2 space-y-2 tr-fast ${task ? 'cursor-pointer' : ''} ${muted ? 'opacity-70' : ''}`}
      style={{
        borderColor: muted ? 'var(--border)' : isBlocked ? 'var(--warn)' : 'var(--ok)',
        background: focused ? 'var(--bg-soft)' : 'transparent',
      }}
      data-testid="delivery-version-card"
    >
      {replyTo && <ReplyQuoteBar replyTo={replyTo} onJumpToKey={onJumpToKey} />}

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
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void pegasApi.reopenTask(task.id, undefined, undefined, undefined, { mode: 'retry_sibling', baseRunId: ev.runId ?? undefined }).then(onRefresh);
              }}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full hover-soft tr-fast"
              style={{ color: 'var(--ink-3)' }}
            >
              <RotateCcw size={11} strokeWidth={1.6} />
              <span>重跑</span>
            </button>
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
        <MarkdownView text={ev.content} />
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
      <div className="pt-0.5 flex flex-wrap items-center justify-between gap-2" onClick={(e) => e.stopPropagation()}>
        <RunFeedbackBar runId={runIdForFeedback} taskId={ev.taskId} eventId={ev.id} />
        <div className="flex flex-wrap items-center gap-2">
          {(() => {
            const tc = ev.metadata?.turnChecks as { status?: string; flaggedCount?: number; checks?: Array<{ message: string }> } | undefined;
            if (!tc || tc.status === 'pass' || !tc.flaggedCount) return null;
            const tip = (tc.checks ?? []).map((c) => c.message).join(' | ');
            return (
              <span title={tip} className="px-2 py-0.5 rounded-full t-xs font-medium" style={{ background: 'var(--amber-bg, rgba(245,158,11,0.12))', color: 'var(--amber, #b45309)' }}>
                ⚠ {tc.flaggedCount} 项自检提醒
              </span>
            );
          })()}
          {(() => {
            const receipt = ev.metadata?.usageReceipt as { line?: string } | undefined;
            if (!receipt?.line) return null;
            return <span className="t-xs t-mono" style={{ color: 'var(--ink-3)' }}>{receipt.line}</span>;
          })()}
        </div>
      </div>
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
      className={`pl-3.5 pr-2 py-2 rounded-r-[14px] border-l-2 space-y-2 tr-fast ${task ? 'cursor-pointer' : ''} ${muted ? 'opacity-70' : ''}`}
      style={{
        borderColor: muted ? 'var(--border)' : 'var(--brand)',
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
