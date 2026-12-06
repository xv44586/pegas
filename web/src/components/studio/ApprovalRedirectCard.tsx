import React, { useId, useState } from 'react';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { ApiError, pegasApi } from '../../api/client.js';

export function approvalRedirectState(event: TimelineEvent) {
  const state = event.metadata.approvalRedirect as { originEventId?: unknown; parentRunId?: unknown; status?: unknown; instruction?: unknown } | undefined;
  if (event.kind !== 'assistant_reply' || typeof state?.originEventId !== 'string' || typeof state.parentRunId !== 'string'
    || (state.status !== 'pending' && state.status !== 'confirmed')) return null;
  return { originEventId: state.originEventId, parentRunId: state.parentRunId, status: state.status,
    instruction: typeof state.instruction === 'string' ? state.instruction : undefined };
}

export function collectPendingApprovalRedirects(task: Task, events: TimelineEvent[] = []) {
  const redirects = new Map<string, TimelineEvent>();
  if (task.status !== 'waiting_approval') return redirects;
  for (const event of events) {
    const state = approvalRedirectState(event);
    if (state?.status === 'pending' && state.parentRunId === task.activeRunId) redirects.set(event.sourceChannel, event);
  }
  return redirects;
}

export function ApprovalRedirectCard({ event, task, onRefresh }: {
  event: TimelineEvent; task?: Task; onRefresh: () => void;
}) {
  const state = approvalRedirectState(event);
  const titleId = useId();
  const contextId = useId();
  const instructionId = useId();
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<'confirmed' | 'closed' | null>(null);
  const [error, setError] = useState('');
  if (!state) return null;
  const confirmed = state.status === 'confirmed' || result === 'confirmed';
  const closed = result === 'closed' || (task && (task.status !== 'waiting_approval' || task.activeRunId !== state.parentRunId));
  const available = task && state.instruction && !confirmed && !closed && event.sourceChannel !== 'telegram';
  const status = confirmed ? '已放弃原申请并提交新指令。'
    : closed ? '原审批已处理，请查看事项当前状态。'
      : event.sourceChannel === 'telegram' ? '请在 Telegram 回复原确认卡「确认改方向」。' : '';

  const confirm = async () => {
    if (!available || sending) return;
    setSending(true);
    setError('');
    try {
      await pegasApi.confirmApprovalRedirect(event.id);
      setResult('confirmed');
      onRefresh();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'approval_redirect_closed') {
        setResult('closed');
        onRefresh();
      } else setError(err instanceof Error ? err.message : '暂时无法确认，请重试。');
    } finally {
      setSending(false);
    }
  };

  return <section className="studio-card p-3.5 space-y-2" aria-labelledby={titleId}>
    <h3 id={titleId} className="t-sm font-medium">{task ? `调整「${task.title}」的方向` : '调整事项方向'}</h3>
    {!confirmed && !closed && <p id={contextId} className="t-sm">确认前，原申请仍待审批。确认后，Pegas 将按新指令继续同一事项。</p>}
    {state.instruction && <details className="t-sm">
      <summary className="cursor-pointer" aria-label="查看完整新指令">
        <span className="inline-block max-w-[calc(100%-1.5em)] truncate align-bottom">{state.instruction}</span>
      </summary>
      <p id={instructionId} tabIndex={0}
        className="mt-1 mb-0 max-h-28 overflow-auto overscroll-contain whitespace-pre-wrap break-words">{state.instruction}</p>
    </details>}
    {available && <button type="button" className="btn-sec px-3 py-1.5 t-sm" aria-describedby={`${contextId} ${instructionId}`} disabled={sending} onClick={() => void confirm()}>
      {sending ? '正在确认…' : '放弃这次申请并按新指令继续'}
    </button>}
    <p role="status" className={status ? 't-xs' : 'sr-only'} style={{ color: 'var(--ink-3)' }}>{status}</p>
    {error && <p role="alert" className="t-sm" style={{ color: 'var(--danger)' }}>{error}</p>}
  </section>;
}
