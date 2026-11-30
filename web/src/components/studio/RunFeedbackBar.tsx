import React, { useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Check, ThumbsDown, ThumbsUp } from 'lucide-react';
import type { RunFeedback, RunFeedbackReason } from '@pegas/contracts';
import { pegasApi } from '../../api/client.js';

const REASON_OPTIONS: Array<{ id: RunFeedbackReason; label: string }> = [
  { id: 'wrong_route', label: '路由错了' },
  { id: 'missing_context', label: '上下文缺了' },
  { id: 'wrong_tool', label: '工具用错了' },
  { id: 'missed_requirement', label: '未按要求改' },
  { id: 'over_edited', label: '过度改动' },
];

export interface RunFeedbackBarProps {
  runId: string;
  taskId?: string | null;
  eventId?: string | null;
  initialFeedback?: RunFeedback | null;
  onSaved?: (feedback: RunFeedback) => void;
}

export const RunFeedbackBar: React.FC<RunFeedbackBarProps> = ({
  runId,
  taskId = null,
  eventId = null,
  initialFeedback = null,
  onSaved,
}) => {
  const reduced = useReducedMotion();
  const [rating, setRating] = useState<'up' | 'down' | null>(initialFeedback?.rating ?? null);
  const [reasons, setReasons] = useState<RunFeedbackReason[]>(initialFeedback?.reasons ?? []);
  const [note, setNote] = useState(initialFeedback?.note ?? '');
  const [showDownPanel, setShowDownPanel] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedHint, setSavedHint] = useState('');

  const persist = async (
    nextRating: 'up' | 'down',
    nextReasons: RunFeedbackReason[],
    nextNote: string,
  ) => {
    setSaving(true);
    try {
      const res = await pegasApi.submitRunFeedback(runId, {
        rating: nextRating,
        reasons: nextReasons,
        note: nextNote.trim(),
        taskId,
        eventId,
      });
      setSavedHint(nextRating === 'up' ? '已标记正向样本' : '已记录归因至复盘日志');
      onSaved?.(res.feedback);
      setTimeout(() => setSavedHint(''), 2200);
    } catch {
      setSavedHint('保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleThumb = (next: 'up' | 'down') => {
    setRating(next);
    if (next === 'up') {
      setShowDownPanel(false);
      setReasons([]);
      void persist('up', [], '');
    } else {
      setShowDownPanel(true);
      void persist('down', reasons, note);
    }
  };

  const toggleReason = (id: RunFeedbackReason) => {
    const next = reasons.includes(id) ? reasons.filter((r) => r !== id) : [...reasons, id];
    setReasons(next);
    setRating('down');
    void persist('down', next, note);
  };

  const submitNote = (e: React.FormEvent) => {
    e.preventDefault();
    setRating('down');
    void persist('down', reasons, note);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={saving}
          onClick={() => handleThumb('up')}
          aria-label="标记此次执行准确"
          aria-pressed={rating === 'up'}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full t-sm tr-fast tactile hover-soft"
          style={{
            color: rating === 'up' ? 'var(--ok)' : 'var(--ink-3)',
            background: rating === 'up' ? 'var(--ok-soft)' : 'transparent',
          }}
        >
          <ThumbsUp size={14} strokeWidth={1.6} />
          {rating === 'up' && <span>满意</span>}
        </button>

        <button
          type="button"
          disabled={saving}
          onClick={() => handleThumb('down')}
          aria-label="标记此次执行有偏差并归因"
          aria-pressed={rating === 'down'}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full t-sm tr-fast tactile hover-soft"
          style={{
            color: rating === 'down' ? 'var(--danger)' : 'var(--ink-3)',
            background: rating === 'down' ? 'var(--danger-soft)' : 'transparent',
          }}
        >
          <ThumbsDown size={14} strokeWidth={1.6} />
          {rating === 'down' && <span>有偏差</span>}
        </button>

        {savedHint && (
          <span className="inline-flex items-center gap-1 t-sm" style={{ color: 'var(--ink-3)' }}>
            <Check size={13} strokeWidth={1.8} />
            {savedHint}
          </span>
        )}
      </div>

      <AnimatePresence initial={false}>
        {showDownPanel && rating === 'down' && (
          <motion.div
            initial={reduced ? false : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={reduced ? undefined : { opacity: 0, height: 0 }}
            transition={{ type: 'spring', stiffness: 420, damping: 34 }}
            className="overflow-hidden"
          >
            <div className="studio-well p-3 space-y-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {REASON_OPTIONS.map((opt) => {
                  const active = reasons.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => toggleReason(opt.id)}
                      className="px-2.5 py-1 rounded-full t-sm tr-fast tactile"
                      style={{
                        background: active ? 'var(--danger-soft)' : 'var(--bg-surface)',
                        color: active ? 'var(--danger)' : 'var(--ink-2)',
                        boxShadow: active ? '0 0 0 1px var(--danger-border)' : 'var(--shadow-btn-secondary)',
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <form onSubmit={submitNote} className="flex items-center gap-2">
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="可选 1 行归因备注（回车保存，沉淀至简报复盘）..."
                  className="flex-1 min-w-0 px-3 py-1.5 rounded-full t-sm focus:outline-none"
                  style={{
                    background: 'var(--bg-surface)',
                    color: 'var(--ink)',
                    boxShadow: 'var(--shadow-btn-secondary)',
                  }}
                />
                <button type="submit" disabled={saving} className="px-3.5 py-1.5 btn-sec t-sm font-medium shrink-0">
                  保存
                </button>
              </form>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
