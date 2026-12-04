import React, { useState } from 'react';
import { ArrowRight, ChevronLeft, ChevronRight, Pencil, Check, X, Smartphone } from 'lucide-react';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { pegasApi, type UploadedAttachment } from '../../api/client.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { RouterTracePanel, RouterTraceTrigger, type RouterTraceData } from './RouterTracePanel.js';

export interface UserMessageBubbleProps {
  versions: TimelineEvent[];
  linkedTask?: Task;
  showSteerReceipt?: boolean;
  onOpenTask?: (task: Task) => void;
  onRefresh: () => void;
}

export const UserMessageBubble: React.FC<UserMessageBubbleProps> = ({
  versions,
  linkedTask,
  showSteerReceipt = false,
  onOpenTask,
  onRefresh,
}) => {
  const [idxOffset, setIdxOffset] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [acting, setActing] = useState(false);
  const [error, setError] = useState('');

  const activeIdx = idxOffset === null ? versions.length - 1 : Math.max(0, Math.min(idxOffset, versions.length - 1));
  const ev = versions[activeIdx]!;
  const meta = (ev.metadata ?? {}) as {
    routerTrace?: RouterTraceData;
    routedTo?: string;
    attachments?: UploadedAttachment[];
    followUpMode?: 'append' | 'steer' | 'supersede';
    followUpStatus?: 'queued' | 'steered' | 'consumed_by_next_run' | 'consumed_by_steer' | 'cancelled' | 'superseded';
    queuedForAfterRunId?: string | null;
    v3SteerStatus?: 'dispatching' | 'accepted' | 'requesting' | 'applied' | 'unknown';
    followUpNeedsReview?: boolean;
    routingClarificationId?: string;
  };

  const handleFollowUpAction = async (action: 'cancel' | 'supersede_now') => {
    if (!linkedTask || acting) return;
    setActing(true);
    try {
      await pegasApi.resolveFollowUp(linkedTask.id, ev.id, action);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法更新这条跟进。');
    } finally {
      setActing(false);
    }
  };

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
    <div className="flex flex-col items-end gap-1.5 group w-full min-w-0">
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

      <div className="w-full flex flex-wrap items-center justify-end gap-1.5 min-h-[22px]">
        {ev.sourceChannel === 'telegram' && (
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full studio-well t-xs"
            style={{ color: 'var(--ink-2)' }}
            title="来自手机 Telegram"
          >
            <Smartphone size={11} strokeWidth={1.7} />
            <span>Telegram</span>
          </span>
        )}
        {linkedTask && onOpenTask && (
          <button
            type="button"
            onClick={() => onOpenTask(linkedTask)}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full t-xs hover-soft tr-fast max-w-[220px]"
            style={{ background: 'var(--brand-soft)', color: 'var(--brand)' }}
            title="点击进入该事情详情"
          >
            <span className="truncate">→ {cleanTaskTitle(linkedTask.title)}</span>
          </button>
        )}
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
        {!editing && !ev.metadata.approvalRedirectForRunId && !ev.metadata.workerClarificationQuestionId && meta.routedTo !== 'routing_answer' && !(meta.routingClarificationId && !ev.taskId) && (
          <button
            type="button"
            onClick={startEdit}
            className="opacity-0 group-hover:opacity-100 focus:opacity-100 px-2 py-0.5 rounded-full t-xs inline-flex items-center gap-1 whitespace-nowrap shrink-0 hover-soft tr-fast"
            style={{ color: 'var(--ink-3)' }}
            title="编辑并重发"
          >
            <Pencil size={12} strokeWidth={1.6} />
            <span>编辑</span>
          </button>
        )}
        {meta.routerTrace && (
          <RouterTraceTrigger
            trace={meta.routerTrace}
            routedTo={meta.routedTo}
            open={traceOpen}
            onToggle={() => setTraceOpen((v) => !v)}
            compact
          />
        )}
      </div>

      {traceOpen && meta.routerTrace && (
        <div className="w-full min-w-0">
          <RouterTracePanel trace={meta.routerTrace} routedTo={meta.routedTo} />
        </div>
      )}

      {showSteerReceipt && linkedTask && (() => {
        const status = meta.followUpStatus;
        const isRunning = linkedTask.status === 'running';
        const isPending = (status === 'queued' || status === 'steered') && !ev.steerConsumedByRunId;
        if (status === 'cancelled') {
          return (
            <div className="px-2.5 py-0.5 rounded-full t-xs" style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}>
              {meta.v3SteerStatus === 'unknown' ? '已放弃跟进，原插话送达仍待确认' : '已取消排队'} · 「{cleanTaskTitle(linkedTask.title)}」
            </div>
          );
        }
        if (meta.v3SteerStatus && status !== 'consumed_by_next_run') {
          const title = cleanTaskTitle(linkedTask.title);
          const label = meta.v3SteerStatus === 'applied' ? `「${title}」本轮已应用插话`
            : meta.v3SteerStatus === 'accepted' || meta.v3SteerStatus === 'requesting' ? `「${title}」已接收插话`
            : meta.v3SteerStatus === 'unknown' ? `「${title}」的插话送达待确认` : `正在向「${title}」投递插话`;
          const canDismiss = meta.v3SteerStatus === 'unknown' && !linkedTask.mergedAt && ['completed', 'failed', 'cancelled'].includes(linkedTask.status);
          return (
            <div className="flex flex-wrap justify-end gap-2 t-xs">
              <button type="button" className="btn-sec px-2.5 py-1" onClick={() => onOpenTask?.(linkedTask)}><span role="status">{label}</span></button>
              {canDismiss && <button type="button" disabled={acting} className="btn-sec px-2.5 py-1"
                onClick={() => void handleFollowUpAction('cancel')}>放弃跟进</button>}
            </div>
          );
        }
        if (isPending) {
          const isQueued = status === 'queued' || meta.followUpMode === 'append';
          const canRerun = isRunning && !meta.followUpNeedsReview && (!meta.queuedForAfterRunId || meta.queuedForAfterRunId === linkedTask.activeRunId);
          return (
            <div
              className="max-w-full flex flex-wrap items-center justify-end gap-1.5 px-2.5 py-1 rounded-full t-xs"
              style={{ background: 'var(--bg-soft)', color: 'var(--ink-2)' }}
            >
              <button
                type="button"
                onClick={() => onOpenTask?.(linkedTask)}
                className="inline-flex items-center gap-1.5 min-w-0 hover:underline"
              >
                <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: isQueued ? 'var(--warn)' : 'var(--brand)' }} />
                <span className="truncate">
                  {meta.followUpNeedsReview ? `「${cleanTaskTitle(linkedTask.title)}」旧轮已替换，跟进待处理` : isQueued
                    ? `「${cleanTaskTitle(linkedTask.title)}」跟进已排队`
                    : `↳ 已插话至「${cleanTaskTitle(linkedTask.title)}」（若本轮未消费将自动接续下轮）`}
                </span>
              </button>
              {canRerun && <button
                type="button"
                disabled={acting}
                onClick={() => void handleFollowUpAction('supersede_now')}
                className="px-2 py-0.5 rounded-full btn-sec t-xs shrink-0"
                style={{ color: 'var(--brand)' }}
              >
                立刻中止并改跑
              </button>}
              <button
                type="button"
                disabled={acting}
                onClick={() => void handleFollowUpAction('cancel')}
                className="px-2 py-0.5 rounded-full hover-soft t-xs shrink-0"
                style={{ color: 'var(--ink-3)' }}
              >
                取消
              </button>
            </div>
          );
        }
        return (
          <button
            type="button"
            onClick={() => onOpenTask?.(linkedTask)}
            className="max-w-full inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full t-xs hover-soft tr-fast"
            style={{ background: 'var(--bg-soft)', color: 'var(--ink-2)' }}
            title="查看任务详情"
          >
            <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: isRunning ? 'var(--brand)' : 'var(--ok)' }} />
            <span className="truncate">
              {status === 'consumed_by_next_run'
                ? `已转入「${cleanTaskTitle(linkedTask.title)}」的后续轮次`
                : isRunning
                ? `↳ 已插话至运行中的「${cleanTaskTitle(linkedTask.title)}」`
                : `↳ 已追加至「${cleanTaskTitle(linkedTask.title)}」`}
            </span>
            <ArrowRight size={11} strokeWidth={1.7} className="shrink-0 opacity-70" />
          </button>
        );
      })()}
      {!editing && error && <p role="status" className="t-sm" style={{ color: 'var(--err)' }}>{error}</p>}
    </div>
  );
};
