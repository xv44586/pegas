import React, { useState } from 'react';
import { ArrowRight, ChevronLeft, ChevronRight, Pencil, Check, X } from 'lucide-react';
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

      {showSteerReceipt && linkedTask && (
        <button
          type="button"
          onClick={() => onOpenTask?.(linkedTask)}
          className="max-w-full inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full t-xs hover-soft tr-fast"
          style={{ background: 'var(--bg-soft)', color: 'var(--ink-2)' }}
          title="查看正在执行的任务详情"
        >
          <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: linkedTask.status === 'running' ? 'var(--brand)' : 'var(--ok)' }} />
          <span className="truncate">
            {linkedTask.status === 'running'
              ? `↳ 已插话至运行中的「${cleanTaskTitle(linkedTask.title)}」（将在当前步骤后接入）`
              : `↳ 已追加至「${cleanTaskTitle(linkedTask.title)}」`}
          </span>
          <ArrowRight size={11} strokeWidth={1.7} className="shrink-0 opacity-70" />
        </button>
      )}
    </div>
  );
};
