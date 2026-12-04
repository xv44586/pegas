import React, { useId, useRef, useState } from 'react';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import type { RunFeedback, RunFeedbackReason, SubmitRunFeedbackInput } from '@pegas/contracts';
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

export interface RunFeedbackEntry {
  feedback: RunFeedback | null;
  status: 'idle' | 'saving' | 'saved' | 'error';
}

export function selectRunFeedback(
  entries: ReadonlyMap<string, RunFeedbackEntry>,
  runId: string,
  initialFeedback: RunFeedback | null,
): RunFeedbackEntry {
  const entry = entries.get(runId);
  const saved = entry?.feedback ?? null;
  const incoming = initialFeedback?.runId === runId ? initialFeedback : null;
  return {
    feedback: incoming && (!saved || incoming.updatedAt > saved.updatedAt) ? incoming : saved,
    status: entry?.status ?? 'idle',
  };
}

type FeedbackInput = Pick<SubmitRunFeedbackInput, 'rating' | 'reasons' | 'note'>;
type FeedbackDetails = Pick<FeedbackInput, 'reasons' | 'note'>;

export const RunFeedbackBar: React.FC<RunFeedbackBarProps> = ({
  runId,
  taskId = null,
  eventId = null,
  initialFeedback = null,
  onSaved,
}) => {
  const [entries, setEntries] = useState<ReadonlyMap<string, RunFeedbackEntry>>(() => new Map());
  const pendingRuns = useRef(new Set<string>());
  const entry = selectRunFeedback(entries, runId, initialFeedback);

  const save = async (input: FeedbackInput) => {
    if (pendingRuns.current.has(runId)) return;
    pendingRuns.current.add(runId);
    const setEntry = (value: RunFeedbackEntry) => {
      setEntries((previous) => new Map(previous).set(runId, value));
    };
    setEntry({ feedback: entry.feedback, status: 'saving' });
    let feedback: RunFeedback;
    try {
      const response = await pegasApi.submitRunFeedback(runId, { ...input, note: input.note.trim(), taskId, eventId });
      feedback = response.feedback;
    } catch {
      setEntry({ feedback: entry.feedback, status: 'error' });
      return;
    } finally {
      pendingRuns.current.delete(runId);
    }
    setEntry({ feedback, status: 'saved' });
    onSaved?.(feedback);
  };

  return <FeedbackEditor key={runId} entry={entry} onSave={(input) => { void save(input); }} />;
};

function FeedbackEditor({ entry, onSave }: { entry: RunFeedbackEntry; onSave: (input: FeedbackInput) => void }) {
  const panelId = useId();
  const noteId = useId();
  const [draft, setDraft] = useState<FeedbackDetails | null>(null);
  const [showDownPanel, setShowDownPanel] = useState(false);
  const rating = entry.feedback?.rating;
  const negative = rating === 'down' ? entry.feedback : null;
  const details = draft ?? { reasons: negative?.reasons ?? [], note: negative?.note ?? '' };
  const saving = entry.status === 'saving';

  const handleThumb = (next: RunFeedback['rating']) => {
    if (saving) return;
    if (next === 'up') {
      setShowDownPanel(false);
      setDraft(null);
      onSave({ rating: 'up', reasons: [], note: '' });
    } else {
      setShowDownPanel((open) => rating !== 'down' || !open);
      if (rating !== 'down') onSave({ rating: 'down', ...details });
    }
  };

  const toggleReason = (id: RunFeedbackReason) => {
    if (saving) return;
    const reasons = details.reasons.includes(id)
      ? details.reasons.filter((reason) => reason !== id)
      : [...details.reasons, id];
    const updated = { ...details, reasons };
    setDraft(updated);
    onSave({ rating: 'down', ...updated });
  };

  const submitNote = (event: React.FormEvent) => {
    event.preventDefault();
    if (!saving) onSave({ rating: 'down', ...details });
  };

  const feedbackMessage = saving ? '保存中…'
    : entry.status === 'error' ? '保存失败，请重试'
      : entry.status === 'saved' ? '反馈已保存' : '';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          aria-disabled={saving || undefined}
          onClick={() => handleThumb('up')}
          aria-label="满意，此次执行准确"
          aria-pressed={rating === 'up'}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full t-sm tr-fast tactile hover-soft"
          style={{
            color: rating === 'up' ? 'var(--ok)' : 'var(--ink-3)',
            background: rating === 'up' ? 'var(--ok-soft)' : 'transparent',
          }}
        >
          <ThumbsUp aria-hidden="true" size={14} strokeWidth={1.6} />
          {rating === 'up' && <span>满意</span>}
        </button>

        <button
          type="button"
          aria-disabled={saving || undefined}
          onClick={() => handleThumb('down')}
          aria-label="有偏差，填写反馈"
          aria-pressed={rating === 'down'}
          aria-controls={panelId}
          aria-expanded={showDownPanel}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full t-sm tr-fast tactile hover-soft"
          style={{
            color: rating === 'down' ? 'var(--danger)' : 'var(--ink-3)',
            background: rating === 'down' ? 'var(--danger-soft)' : 'transparent',
          }}
        >
          <ThumbsDown aria-hidden="true" size={14} strokeWidth={1.6} />
          {rating === 'down' && <span>有偏差</span>}
        </button>

        <span
          role="status"
          className={saving || entry.status === 'error' ? 't-sm' : 'sr-only'}
          style={{ color: entry.status === 'error' ? 'var(--danger)' : 'var(--ink-3)' }}
        >
          {feedbackMessage}
        </span>
      </div>

      <div id={panelId} hidden={!showDownPanel} className="studio-well p-3 space-y-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {REASON_OPTIONS.map((option) => {
            const active = details.reasons.includes(option.id);
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                aria-disabled={saving || undefined}
                onClick={() => toggleReason(option.id)}
                className="px-2.5 py-1 rounded-full t-sm tr-fast tactile"
                style={{
                  background: active ? 'var(--danger-soft)' : 'var(--bg-surface)',
                  color: active ? 'var(--danger)' : 'var(--ink-2)',
                  boxShadow: active ? '0 0 0 1px var(--danger-border)' : 'var(--shadow-btn-secondary)',
                }}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        <form onSubmit={submitNote} className="flex items-center gap-2">
          <label htmlFor={noteId} className="sr-only">反馈备注</label>
          <input
            id={noteId}
            value={details.note}
            onChange={(event) => setDraft({ ...details, note: event.target.value })}
            readOnly={saving}
            maxLength={1000}
            placeholder="补充说明（选填）"
            className="flex-1 min-w-0 px-3 py-1.5 rounded-full t-sm"
            style={{
              background: 'var(--bg-surface)',
              color: 'var(--ink)',
              boxShadow: 'var(--shadow-btn-secondary)',
            }}
          />
          <button type="submit" aria-disabled={saving || undefined} className="px-3.5 py-1.5 btn-sec t-sm font-medium shrink-0">
            保存
          </button>
        </form>
      </div>
    </div>
  );
}
