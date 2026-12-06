import React, { useRef, useState } from 'react';
import { Clock, Plus } from 'lucide-react';
import { pegasApi, type ScheduleItem } from '../../api/client.js';

export interface RailSchedulesTabProps {
  schedules: ScheduleItem[];
  onChange: (next: ScheduleItem[]) => void;
  onReload: () => void;
}

function formatScheduleTime(item: ScheduleItem): string {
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

export const RailSchedulesTab: React.FC<RailSchedulesTabProps> = ({
  schedules,
  onChange,
  onReload,
}) => {
  const [creating, setCreating] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [delayMin, setDelayMin] = useState('30');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);

  const handleToggle = async (item: ScheduleItem) => {
    if (item.enabled === false) return;
    const nextMode = item.dispatchMode === 'off' ? 'auto' : 'off';
    try {
      await pegasApi.updateScheduleMode(item.id, nextMode);
      onChange(schedules.map((s) => (s.id === item.id ? { ...s, dispatchMode: nextMode } : s)));
    } catch {
      setNotice('切换定时状态失败');
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = prompt.trim();
    const parsed = Number.parseInt(delayMin, 10);
    const minutes = Math.min(10080, Math.max(1, Number.isFinite(parsed) ? parsed : 30));
    if (!text || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setNotice(null);
    try {
      await pegasApi.scheduleFollowUp({ prompt: text, delaySeconds: minutes * 60 });
      setPrompt('');
      setCreating(false);
      onReload();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '创建定时任务失败');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-2 px-0.5">
      <button
        type="button"
        onClick={() => setCreating((v) => !v)}
        className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded-[10px] btn-sec t-xs font-medium"
      >
        <Plus size={13} />
        <span>新建定时任务</span>
      </button>

      {creating && (
        <form onSubmit={handleCreate} className="studio-card p-2.5 space-y-2">
          <input
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="定时提醒或任务内容…"
            className="w-full px-2 py-1.5 rounded-lg studio-well t-xs focus:outline-none"
            style={{ color: 'var(--ink)' }}
            required
          />
          <div className="flex items-center gap-1.5">
            <span className="t-xs shrink-0" style={{ color: 'var(--ink-3)' }}>延迟</span>
            <input
              type="number"
              min={1}
              max={10080}
              value={delayMin}
              onChange={(e) => setDelayMin(e.target.value)}
              className="w-16 px-2 py-1 rounded-lg studio-well t-xs t-num focus:outline-none"
              style={{ color: 'var(--ink)' }}
            />
            <span className="t-xs" style={{ color: 'var(--ink-3)' }}>分钟后</span>
          </div>
          <div className="flex justify-end gap-1.5">
            <button type="button" onClick={() => setCreating(false)} className="px-2 py-1 rounded-lg hover-soft t-xs" style={{ color: 'var(--ink-3)' }}>
              取消
            </button>
            <button type="submit" disabled={submitting} className="px-2.5 py-1 rounded-lg btn-ink t-xs disabled:opacity-50">{submitting ? '创建中…' : '创建'}</button>
          </div>
        </form>
      )}

      {notice && (
        <div className="px-2 py-1 rounded-lg t-xs" style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}>
          {notice}
        </div>
      )}

      {schedules.length === 0 ? (
        <div className="px-3 py-6 text-center t-xs" style={{ color: 'var(--ink-3)' }}>
          暂无定时任务，可在主对话自然语言创建或点击上方新建
        </div>
      ) : (
        <div className="space-y-1">
          {schedules.map((s) => {
            const finished = s.enabled === false;
            const active = !finished && s.dispatchMode !== 'off';
            const timeLabel = formatScheduleTime(s);
            return (
              <div key={s.id} className="px-2.5 py-2 rounded-[10px] studio-well space-y-1">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex items-center gap-1.5 min-w-0 t-xs font-medium truncate" style={{ color: 'var(--ink)' }}>
                    <Clock size={12} style={{ color: active ? 'var(--brand)' : 'var(--ink-3)' }} className="shrink-0" />
                    <span className="truncate">{s.title || s.id}</span>
                  </span>
                  {finished ? (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0" style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}>
                      已完成
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleToggle(s)}
                      className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0 tr-fast"
                      style={active ? { background: 'var(--ok-soft)', color: 'var(--ok)' } : { background: 'var(--bg-soft)', color: 'var(--ink-3)' }}
                    >
                      {active ? '已启用' : '已暂停'}
                    </button>
                  )}
                </div>
                {timeLabel && (
                  <div className="text-[11px] t-mono truncate" style={{ color: 'var(--ink-3)' }}>
                    {timeLabel}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
