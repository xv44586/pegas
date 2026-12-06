import React, { useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { pegasApi, type ScheduleItem } from '../../api/client.js';
import { ScheduleCard } from './ScheduleCard.js';

export interface RailSchedulesTabProps {
  schedules: ScheduleItem[];
  onChange: (next: ScheduleItem[]) => void;
  onReload: () => void;
}

export const RailSchedulesTab: React.FC<RailSchedulesTabProps> = ({
  schedules,
  onChange,
  onReload,
}) => {
  const [creating, setCreating] = useState(false);
  const [mode, setMode] = useState<'delay' | 'cron'>('delay');
  const [prompt, setPrompt] = useState('');
  const [delayMin, setDelayMin] = useState('30');
  const [cronExpr, setCronExpr] = useState('0 9 * * *');
  const [untilDate, setUntilDate] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [completedOpen, setCompletedOpen] = useState<boolean | null>(null);

  const activeItems = schedules.filter((s) => s.enabled !== false);
  const completedItems = schedules.filter((s) => s.enabled === false);
  const showCompleted = completedOpen ?? activeItems.length === 0;

  const handleToggle = async (item: ScheduleItem) => {
    if (item.enabled === false) return;
    const nextMode = item.dispatchMode === 'off' ? 'auto' : 'off';
    setBusyId(item.id);
    setNotice(null);
    try {
      await pegasApi.updateScheduleMode(item.id, nextMode);
      onChange(
        schedules.map((s) =>
          s.id === item.id
            ? { ...s, dispatchMode: nextMode, ...(nextMode === 'auto' ? { consecutiveFailures: 0 } : {}) }
            : s,
        ),
      );
    } catch {
      setNotice('切换定时状态失败');
    } finally {
      setBusyId(null);
    }
  };

  const handleRunNow = async (item: ScheduleItem) => {
    setBusyId(item.id);
    setNotice(null);
    try {
      await pegasApi.runScheduleNow(item.id);
      setNotice(`已触发「${item.title || item.id}」立即执行`);
      onReload();
    } catch {
      setNotice('立即执行失败');
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveEdit = async (
    item: ScheduleItem,
    patch: { title: string; prompt: string; cron?: string; runAt?: string; until?: string | null; enabled?: boolean },
  ) => {
    setBusyId(item.id);
    setNotice(null);
    try {
      const res = await pegasApi.updateSchedule(item.id, {
        ...patch,
        timezone: item.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      });
      onChange(schedules.map((s) => (s.id === item.id ? res.schedule : s)));
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '更新定时任务失败');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (item: ScheduleItem) => {
    setBusyId(item.id);
    setNotice(null);
    try {
      await pegasApi.deleteSchedule(item.id);
      onChange(schedules.filter((s) => s.id !== item.id));
    } catch {
      setNotice('删除定时任务失败');
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = prompt.trim();
    if (!text || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setNotice(null);
    try {
      if (mode === 'cron') {
        const until = untilDate ? new Date(`${untilDate}T23:59:59`).toISOString() : undefined;
        await pegasApi.createSchedule({
          title: text.slice(0, 60),
          prompt: text,
          cron: cronExpr.trim(),
          ...(until ? { until } : {}),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        });
      } else {
        const parsed = Number.parseInt(delayMin, 10);
        const minutes = Math.min(10080, Math.max(1, Number.isFinite(parsed) ? parsed : 30));
        await pegasApi.scheduleFollowUp({ prompt: text, delaySeconds: minutes * 60 });
      }
      setPrompt('');
      setUntilDate('');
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
          <div className="grid grid-cols-2 p-0.5 rounded-lg studio-well text-[11px]">
            <button type="button" onClick={() => setMode('delay')} className="py-1 rounded-md font-medium"
              style={mode === 'delay' ? { background: 'var(--bg-surface)', color: 'var(--ink)' } : { color: 'var(--ink-3)' }}>
              延迟一次
            </button>
            <button type="button" onClick={() => setMode('cron')} className="py-1 rounded-md font-medium"
              style={mode === 'cron' ? { background: 'var(--bg-surface)', color: 'var(--ink)' } : { color: 'var(--ink-3)' }}>
              Cron 周期
            </button>
          </div>
          <input
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="定时提醒或任务内容…"
            className="w-full px-2 py-1.5 rounded-lg studio-well t-xs focus:outline-none"
            style={{ color: 'var(--ink)' }}
            required
          />
          {mode === 'delay' ? (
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
          ) : (
            <div className="space-y-1.5">
              <input
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                placeholder="Cron 表达式（如 0 9 * * *）"
                className="w-full px-2 py-1.5 rounded-lg studio-well t-xs t-mono focus:outline-none"
                style={{ color: 'var(--ink)' }}
                required
              />
              <label className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--ink-3)' }}>
                <span className="shrink-0">截止日</span>
                <input
                  type="date"
                  value={untilDate}
                  onChange={(e) => setUntilDate(e.target.value)}
                  className="flex-1 min-w-0 px-1.5 py-0.5 rounded-md studio-well t-xs focus:outline-none"
                  style={{ color: 'var(--ink)' }}
                />
              </label>
            </div>
          )}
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
        <div className="space-y-2">
          {activeItems.length > 0 && (
            <div className="space-y-1">
              {activeItems.map((s) => (
                <ScheduleCard
                  key={s.id}
                  item={s}
                  busy={busyId === s.id}
                  onToggle={handleToggle}
                  onRunNow={handleRunNow}
                  onSaveEdit={handleSaveEdit}
                  onDelete={handleDelete}
                />
              ))}
            </div>
          )}

          {completedItems.length > 0 && (
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => setCompletedOpen(!showCompleted)}
                className="w-full flex items-center gap-1 px-1 py-0.5 text-[11px] font-medium hover-soft rounded-md"
                style={{ color: 'var(--ink-3)' }}
              >
                {showCompleted ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>已完成 ({completedItems.length})</span>
              </button>
              {showCompleted && completedItems.map((s) => (
                <ScheduleCard
                  key={s.id}
                  item={s}
                  busy={busyId === s.id}
                  onToggle={handleToggle}
                  onRunNow={handleRunNow}
                  onSaveEdit={handleSaveEdit}
                  onDelete={handleDelete}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
