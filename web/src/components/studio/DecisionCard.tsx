import React, { useEffect, useId, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, ShieldAlert, ShieldCheck, Shield } from 'lucide-react';
import type { DecisionContext } from '@pegas/contracts';
import { VisualEvidence, type VisualEvidenceItem } from './VisualEvidence.js';

export interface DecisionAction {
  id: string;
  label: string;
  variant: 'primary' | 'secondary' | 'danger';
  onClick: (note?: string) => Promise<void> | void;
}

export interface DecisionCardProps {
  badge: string;
  title: string;
  meta?: string;
  decisionContext?: DecisionContext;
  fallbackBackground?: string;
  fallbackDecision?: string;
  fallbackImpact?: string;
  rawCommand?: string;
  previewLabel?: string;
  notePlaceholder?: string;
  noteLabel?: string;
  deferRejectionNote?: boolean;
  fields?: React.ReactNode;
  visual?: VisualEvidenceItem;
  actions: DecisionAction[];
  onOpenArchive?: () => void;
}

export const DecisionCard: React.FC<DecisionCardProps> = ({
  badge,
  title,
  meta,
  decisionContext,
  fallbackBackground,
  fallbackDecision,
  fallbackImpact,
  rawCommand,
  previewLabel = '查看原始命令与细节',
  notePlaceholder,
  noteLabel,
  deferRejectionNote,
  fields,
  visual,
  actions,
  onOpenArchive,
}) => {
  const [showRaw, setShowRaw] = useState(false);
  const noteId = useId();
  const noteInput = useRef<HTMLInputElement>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [confirmedLabel, setConfirmedLabel] = useState<string | null>(null);

  useEffect(() => {
    if (noteOpen) noteInput.current?.focus();
  }, [noteOpen]);

  const risk = decisionContext?.riskLevel ?? 'medium';
  const bg = decisionContext?.background || (fallbackBackground ?? '来自当前后台任务执行链路');
  const decision = decisionContext?.decision || fallbackDecision || title;
  const impact = decisionContext?.impact || fallbackImpact || '确认后将立即恢复或调整当前后台任务执行';
  const raw = decisionContext?.rawDetail || rawCommand;

  const riskBadge =
    risk === 'high'
      ? { label: '高危 · 不可逆', color: 'var(--danger)', bg: 'var(--danger-soft)', Icon: ShieldAlert }
      : risk === 'low'
        ? { label: '可逆 · 低风险', color: 'var(--ok)', bg: 'var(--ok-soft)', Icon: ShieldCheck }
        : { label: '需确认 · 中风险', color: 'var(--warn)', bg: 'var(--warn-soft)', Icon: Shield };

  const handleAction = async (act: DecisionAction) => {
    if (deferRejectionNote && act.id === 'reject' && !noteOpen) {
      setActionError('');
      setNoteOpen(true);
      return;
    }
    setBusyId(act.id);
    setActionError('');
    try {
      await act.onClick(note.trim() || undefined);
      setConfirmedLabel(act.label);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '操作失败，请重试。');
    } finally {
      setBusyId(null);
    }
  };

  if (confirmedLabel) {
    return (
      <div className="studio-well px-4 py-3 flex items-center justify-between gap-3 transition-all duration-150">
        <div className="flex items-center gap-2.5 min-w-0">
          <CheckCircle2 size={16} strokeWidth={1.7} style={{ color: 'var(--ok)' }} className="shrink-0" />
          <span className="t-sm font-medium truncate" style={{ color: 'var(--ink)' }}>{title}</span>
          <span className="t-sm shrink-0" style={{ color: 'var(--ink-3)' }}>· 已选择「{confirmedLabel}」</span>
        </div>
        {onOpenArchive && (
          <button type="button" onClick={onOpenArchive} className="t-sm font-medium hover:underline shrink-0" style={{ color: 'var(--brand)' }}>
            完整档案
          </button>
        )}
      </div>
    );
  }

  return (
    <section className="studio-card p-5 space-y-3.5 transition-all duration-150">
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="min-w-0 flex items-center gap-2.5">
          <span
            className="w-2.5 h-2.5 rounded-full shrink-0"
            style={{ background: risk === 'high' ? 'var(--danger)' : 'var(--warn)' }}
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="t-sm font-semibold" style={{ color: risk === 'high' ? 'var(--danger)' : 'var(--warn)' }}>
                {badge}
              </span>
              <span className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>{title}</span>
            </div>
            {meta && <div className="t-sm t-num" style={{ color: 'var(--ink-3)' }}>{meta}</div>}
          </div>
        </div>
        <span
          className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full t-sm font-medium shrink-0"
          style={{ background: riskBadge.bg, color: riskBadge.color }}
        >
          <riskBadge.Icon size={13} strokeWidth={1.7} />
          <span>{riskBadge.label}</span>
        </span>
      </div>

      {/* 3-Second Decision Context Recessed Well */}
      <dl className="studio-well p-3.5 grid grid-cols-[52px_1fr] gap-y-2 gap-x-3 m-0 t-sm">
        {bg && <>
          <dt className="font-medium" style={{ color: 'var(--ink-3)' }}>背景</dt>
          <dd className="m-0" style={{ color: 'var(--ink)' }}>{bg}</dd>
        </>}
        <dt className="font-medium" style={{ color: 'var(--ink-3)' }}>决策</dt>
        <dd className="m-0 min-w-0 break-words font-medium" style={{ color: 'var(--ink)' }}>{decision}</dd>
        <dt className="font-medium" style={{ color: 'var(--ink-3)' }}>影响</dt>
        <dd className="m-0" style={{ color: risk === 'high' ? 'var(--danger)' : risk === 'low' ? 'var(--ok)' : 'var(--ink-2)' }}>
          {impact}
        </dd>
      </dl>

      {visual && <VisualEvidence item={visual} compact />}

      {raw && (
        <div>
          <button
            type="button"
            aria-expanded={showRaw}
            onClick={() => setShowRaw((v) => !v)}
            className="inline-flex items-center gap-1 t-sm hover-soft px-2 py-0.5 rounded-full tr-fast"
            style={{ color: 'var(--ink-3)' }}
          >
            {showRaw ? <ChevronDown size={14} strokeWidth={1.6} /> : <ChevronRight size={14} strokeWidth={1.6} />}
            <span>{previewLabel}</span>
          </button>
          {showRaw && (
            <pre
              className="mt-2 p-3 rounded-[12px] t-mono t-sm overflow-x-auto whitespace-pre-wrap break-all"
              style={{ background: 'var(--code-bg)', color: 'var(--code-fg)' }}
            >
              {raw}
            </pre>
          )}
        </div>
      )}

      {fields}
      {(noteLabel || notePlaceholder) && (!deferRejectionNote || noteOpen) && (
        <div className="space-y-1">
          {noteLabel && <label htmlFor={noteId} className="block t-sm">{noteLabel}</label>}
          <input
            id={noteId}
            ref={noteInput}
            type="text"
            value={note}
            onChange={(e) => { setNote(e.target.value); setActionError(''); }}
            aria-label={noteLabel ? undefined : notePlaceholder}
            placeholder={notePlaceholder}
            className="w-full px-3 py-2 rounded-[12px] t-sm studio-well"
            style={{ color: 'var(--ink)' }}
          />
        </div>
      )}
      <div role="alert" className={actionError ? 't-sm' : 'sr-only'} style={{ color: 'var(--danger)' }}>{actionError}</div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          {actions.map((act) => (
            <button
              key={act.id}
              type="button"
              disabled={busyId !== null}
              aria-expanded={deferRejectionNote && act.id === 'reject' ? noteOpen : undefined}
              onClick={() => void handleAction(act)}
              className={`px-4 py-1.5 t-sm font-medium tr-fast ${
                act.variant === 'primary' ? 'btn-ink' : 'btn-sec'
              }`}
              style={act.variant === 'danger' ? { color: 'var(--danger)' } : undefined}
            >
              {busyId === act.id ? '处理中…' : noteOpen && act.id === 'reject' ? '提交拒绝' : act.label}
            </button>
          ))}
        </div>
        {onOpenArchive && (
          <button
            type="button"
            onClick={onOpenArchive}
            className="inline-flex items-center gap-1 t-sm font-medium hover:underline"
            style={{ color: 'var(--ink-2)' }}
          >
            <span>完整档案</span>
            <ChevronRight size={14} strokeWidth={1.6} />
          </button>
        )}
      </div>
    </section>
  );
};
