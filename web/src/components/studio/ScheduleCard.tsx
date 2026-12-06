import React, { useState } from 'react';
import { Clock, Pause, Pencil, Play, Trash2, Zap } from 'lucide-react';
import type { ScheduleItem } from '../../api/client.js';

export interface ScheduleCardProps {
  item: ScheduleItem;
  busy?: boolean;
  onToggle: (item: ScheduleItem) => Promise<void>;
  onRunNow: (item: ScheduleItem) => Promise<void>;
  onSaveEdit: (
    item: ScheduleItem,
    patch: { title: string; prompt: string; cron?: string; runAt?: string; until?: string | null; enabled?: boolean },
  ) => Promise<void>;
  onDelete: (item: ScheduleItem) => Promise<void>;
}

function isIsoInstant(value?: string): boolean {
  if (!value) return false;
  return /^\d{4}-\d{2}-\d{2}T/.test(value.trim()) && Number.isFinite(Date.parse(value));
}

function toDatetimeLocal(iso?: string | null): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatScheduleTime(item: ScheduleItem): string {
  if (item.nextRunAt) {
    const ts = Date.parse(item.nextRunAt);
    if (Number.isFinite(ts)) {
      return new Date(ts).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
    }
  }
  return item.cronOrRunAt ?? '';
}

export const ScheduleCard: React.FC<ScheduleCardProps> = ({
  item,
  busy = false,
  onToggle,
  onRunNow,
  onSaveEdit,
  onDelete,
}) => {
  const finished = item.enabled === false;
  const tripped = (item.consecutiveFailures ?? 0) >= 3 && item.dispatchMode === 'off';
  const active = !finished && item.dispatchMode !== 'off';
  const isCron = Boolean(item.cronOrRunAt && !isIsoInstant(item.cronOrRunAt));

  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [editPrompt, setEditPrompt] = useState(item.prompt || item.title || '');
  const [editCron, setEditCron] = useState(isCron ? (item.cronOrRunAt ?? '') : '');
  const [editRunAt, setEditRunAt] = useState(!isCron ? toDatetimeLocal(item.nextRunAt || item.cronOrRunAt) : '');
  const [editUntil, setEditUntil] = useState(item.until ? item.until.slice(0, 10) : '');

  const openEdit = () => {
    setEditPrompt(item.prompt || item.title || '');
    setEditCron(isCron ? (item.cronOrRunAt ?? '') : '');
    setEditRunAt(!isCron ? toDatetimeLocal(item.nextRunAt || item.cronOrRunAt) : '');
    setEditUntil(item.until ? item.until.slice(0, 10) : '');
    setConfirmingDelete(false);
    setEditing(true);
  };

  const handleSubmitEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = editPrompt.trim();
    if (!text) return;
    const patch: { title: string; prompt: string; cron?: string; runAt?: string; until?: string | null; enabled?: boolean } = {
      title: text.slice(0, 60),
      prompt: text,
      until: editUntil ? new Date(`${editUntil}T23:59:59`).toISOString() : null,
      enabled: true,
    };
    if (isCron && editCron.trim()) {
      patch.cron = editCron.trim();
    } else if (!isCron && editRunAt) {
      const ts = Date.parse(editRunAt);
      if (Number.isFinite(ts)) patch.runAt = new Date(ts).toISOString();
    }
    await onSaveEdit(item, patch);
    setEditing(false);
  };

  const timeLabel = formatScheduleTime(item);
  const badgeText = finished ? '已完成' : tripped ? '熔断暂停' : active ? '运行中' : '已暂停';
  const badgeStyle = active
    ? { background: 'var(--ok-soft)', color: 'var(--ok)' }
    : tripped
      ? { background: 'var(--warn-soft)', color: 'var(--warn)' }
      : { background: 'var(--bg-soft)', color: 'var(--ink-3)' };

  return (
    <div className="px-2.5 py-2 rounded-[10px] studio-well space-y-1.5">
      <div className="flex items-center justify-between gap-1.5">
        <span className="flex items-center gap-1.5 min-w-0 t-xs font-medium truncate" style={{ color: 'var(--ink)' }}>
          <Clock size={12} style={{ color: active ? 'var(--brand)' : 'var(--ink-3)' }} className="shrink-0" />
          <span className="truncate">{item.title || item.id}</span>
        </span>
        <span className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0" style={badgeStyle}>
          {badgeText}
        </span>
      </div>

      {(timeLabel || item.until) && (
        <div className="text-[11px] t-mono truncate" style={{ color: 'var(--ink-3)' }}>
          {timeLabel}{item.until ? ` · 截止 ${item.until.slice(0, 10)}` : ''}
        </div>
      )}

      {editing ? (
        <form onSubmit={(e) => void handleSubmitEdit(e)} className="pt-1 space-y-1.5">
          <input
            value={editPrompt}
            onChange={(e) => setEditPrompt(e.target.value)}
            placeholder="定时提醒或任务内容…"
            className="w-full px-2 py-1 rounded-md t-xs focus:outline-none"
            style={{ background: 'var(--bg-surface)', color: 'var(--ink)' }}
            required
          />
          {isCron ? (
            <input
              value={editCron}
              onChange={(e) => setEditCron(e.target.value)}
              placeholder="Cron 表达式（如 0 9 * * *）"
              className="w-full px-2 py-1 rounded-md t-xs t-mono focus:outline-none"
              style={{ background: 'var(--bg-surface)', color: 'var(--ink)' }}
              required
            />
          ) : (
            <input
              type="datetime-local"
              value={editRunAt}
              onChange={(e) => setEditRunAt(e.target.value)}
              className="w-full px-2 py-1 rounded-md t-xs t-mono focus:outline-none"
              style={{ background: 'var(--bg-surface)', color: 'var(--ink)' }}
            />
          )}
          {isCron && (
            <label className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--ink-3)' }}>
              <span className="shrink-0">截止日</span>
              <input
                type="date"
                value={editUntil}
                onChange={(e) => setEditUntil(e.target.value)}
                className="flex-1 min-w-0 px-1.5 py-0.5 rounded-md t-xs focus:outline-none"
                style={{ background: 'var(--bg-surface)', color: 'var(--ink)' }}
              />
            </label>
          )}
          <div className="flex justify-end gap-1.5">
            <button type="button" onClick={() => setEditing(false)} className="px-2 py-0.5 rounded-md hover-soft text-[11px]" style={{ color: 'var(--ink-3)' }}>
              取消
            </button>
            <button type="submit" disabled={busy} className="px-2 py-0.5 rounded-md btn-ink text-[11px] disabled:opacity-50">
              保存
            </button>
          </div>
        </form>
      ) : confirmingDelete ? (
        <div className="flex items-center justify-between gap-1.5 pt-0.5 text-[11px]">
          <span style={{ color: 'var(--warn)' }}>确认删除？</span>
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => setConfirmingDelete(false)} className="px-1.5 py-0.5 rounded-md hover-soft" style={{ color: 'var(--ink-3)' }}>
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onDelete(item).finally(() => setConfirmingDelete(false))}
              className="px-1.5 py-0.5 rounded-md disabled:opacity-50"
              style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}
            >
              删除
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-1 pt-0.5">
          {!finished && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onToggle(item)}
              title={active ? '暂停定时任务' : '恢复定时任务'}
              aria-label={active ? '暂停定时任务' : '恢复定时任务'}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md hover-soft text-[11px] disabled:opacity-50"
              style={{ color: 'var(--ink-2)' }}
            >
              {active ? <Pause size={11} /> : <Play size={11} />}
              <span>{active ? '暂停' : '开始'}</span>
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void onRunNow(item)}
            title="立即执行一次"
            aria-label="立即执行一次"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md hover-soft text-[11px] disabled:opacity-50"
            style={{ color: 'var(--ink-2)' }}
          >
            <Zap size={11} />
            <span>{finished ? '再执行' : '试跑'}</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={openEdit}
            title="编辑定时任务"
            aria-label="编辑定时任务"
            className="p-1 rounded-md hover-soft disabled:opacity-50 ml-auto"
            style={{ color: 'var(--ink-3)' }}
          >
            <Pencil size={11} />
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmingDelete(true)}
            title="删除定时任务"
            aria-label="删除定时任务"
            className="p-1 rounded-md hover-soft disabled:opacity-50"
            style={{ color: 'var(--ink-3)' }}
          >
            <Trash2 size={11} />
          </button>
        </div>
      )}
    </div>
  );
};
