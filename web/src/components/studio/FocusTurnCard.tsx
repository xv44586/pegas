import React, { useState } from 'react';
import { AlertCircle, ChevronRight, Cpu, Loader2, Send } from 'lucide-react';
import type { ResolvedApproval } from '@pegas/contracts';
import { hasDiffPreview } from '../../api/task-types.js';
import { MarkdownView } from '../MarkdownView.js';
import { InboxDeliveryContent } from './InboxDeliveryContent.js';
import { PegasAvatar } from '../PegasAvatar.js';
import { formatDurationChinese } from './run-activity-grouping.js';
import { LiveActivityStream } from './RunActivityStream.js';
import type { ThreadTurn, TurnFollowUpMessage } from './turn-aggregator.js';
import { buildRejectionSegments } from './turn-rejection-segments.js';
import { TurnArtifactDisclosure } from './TurnArtifactDisclosure.js';

const followUpLabels: Record<string, string> = {
  cancelled: '已取消', queued: '跟进已排队', dispatching: '正在投递插话', accepted: '已接收插话',
  requesting: '已接收插话', applied: '本轮已应用插话', unknown: '插话送达待确认', consumed_by_next_run: '已接续追加',
  replaced_queue: '旧轮已替换，跟进待处理', dismissed_unknown: '已放弃跟进，原插话送达仍待确认',
  redirected: '已按新指令继续', clarified: '澄清答复已提交', approval_rejected: '附理由拒绝',
};

export interface FocusTurnCardProps {
  taskId?: string;
  turn: ThreadTurn;
  approvalHistory?: ResolvedApproval[];
  displayedResultRunId?: string | null;
  activeRunId?: string | null;
  collapseRunningProcess?: boolean;
  liveDelta?: string;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

export function ResolvedApprovalItem({ decision, hideNote = false }: { decision: ResolvedApproval; hideNote?: boolean }) {
  const note = !hideNote ? decision.resolutionNote?.trim() : '';
  return (
    <li className="flex flex-wrap gap-x-2 gap-y-1 break-words t-xs">
      <span className="font-medium">
        {decision.status === 'approved' ? '已批准' : decision.status === 'rejected' ? '已拒绝' : '已结束'}
      </span>
      <span>{decision.summary}</span>
      {decision.resolvedAt && <time dateTime={decision.resolvedAt}>{formatTime(decision.resolvedAt)}</time>}
      {note && (
        <span className="w-full pl-2 border-l-2 border-[var(--border)] text-[var(--ink)] whitespace-pre-wrap break-words">
          {note}
        </span>
      )}
    </li>
  );
}

function FollowUpMessageRow({ message }: { message: TurnFollowUpMessage }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <div
        className="max-w-[80%] rounded-[14px] px-3.5 py-2 t-sm whitespace-pre-wrap break-words border"
        style={{ background: 'var(--bg-soft)', borderColor: 'var(--border)', color: 'var(--ink)' }}
      >
        {message.content}
      </div>
      <div className="flex items-center gap-1.5 px-1 t-xs" style={{ color: 'var(--ink-3)' }}>
        <span
          role="status"
          className="px-1.5 py-0.5 rounded-full font-medium"
          style={
            message.status === 'cancelled'
              ? { background: 'var(--bg-soft)', color: 'var(--ink-3)' }
              : message.status === 'queued' || message.status === 'approval_rejected'
                ? { background: 'var(--warn-soft)', color: 'var(--warn)' }
                : { background: 'var(--brand-soft)', color: 'var(--brand)' }
          }
        >
          {followUpLabels[message.status] ?? (message.mode === 'append' ? '已接续追加' : '实时插话')}
        </span>
        {message.sourceChannel === 'telegram' && <span>Telegram</span>}
        {message.createdAt && <span className="t-num">{formatTime(message.createdAt)}</span>}
      </div>
    </div>
  );
}

function ProcessDisclosure({ label, entries }: { label: string; entries: ThreadTurn['activity'] }) {
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  return (
    <div className="space-y-2.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        data-open={String(open)}
        className="disclosure-row inline-flex items-center gap-1.5 t-sm py-0.5"
        aria-expanded={open}
      >
        <span>{label}</span>
        <span className="disclosure-chevron inline-flex items-center shrink-0">
          <ChevronRight size={14} strokeWidth={1.7} />
        </span>
      </button>
      {open && (
        <div className="pb-1">
          <LiveActivityStream entries={entries} />
        </div>
      )}
    </div>
  );
}

export const FocusTurnCard: React.FC<FocusTurnCardProps> = React.memo(({
  turn, approvalHistory, liveDelta, displayedResultRunId, activeRunId, collapseRunningProcess,
  taskId,
}) => {
  const [processOpen, setProcessOpen] = useState(false);
  const isRunning = turn.status === 'running';
  const showInlineProcess = isRunning && !collapseRunningProcess;
  const durationLabel = formatDurationChinese(turn.durationMs);
  const stepCount = turn.activity.length;
  const shownResult = displayedResultRunId && turn.primaryRun?.id === displayedResultRunId;
  const shownFailure = activeRunId && turn.primaryRun?.id === activeRunId;
  const decisions = approvalHistory?.filter((approval) => turn.runs.some((run) => run.id === approval.runId)) ?? [];
  const artifacts = turn.artifacts.filter((artifact) => !(displayedResultRunId && artifact.runId === displayedResultRunId)
    && !(activeRunId && artifact.runId === activeRunId && hasDiffPreview(artifact)));
  const rejectionFlow = buildRejectionSegments(turn, decisions, artifacts);
  const previewEventId = turn.deliveryEventId && turn.primaryRun?.status === 'succeeded'
    && (activeRunId === undefined || turn.primaryRun.id === activeRunId)
    ? turn.deliveryEventId
    : undefined;
  const triggerLabel = durationLabel
    ? `${durationLabel}${stepCount > 0 ? ` · ${stepCount} 步过程` : ''}`
    : stepCount > 0
      ? `查看过程 (${stepCount} 步)`
      : null;

  return (
    <article className="space-y-4">
      {/* User Prompt Row (Right-aligned) */}
      <div className="flex flex-col items-end gap-1">
        <div
          className="max-w-[85%] rounded-[18px] rounded-br-[6px] px-4 py-2.5 t-body whitespace-pre-wrap break-words"
          style={{ background: 'var(--bg-user)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
        >
          {turn.userText}
        </div>
        <div className="flex items-center gap-2 px-1 t-xs" style={{ color: 'var(--ink-3)' }}>
          <span>第 {turn.index} 轮</span>
          {turn.sourceChannel === 'telegram' && (
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full font-medium"
              style={{ background: 'var(--brand-soft)', color: 'var(--brand)' }}
            >
              <Send size={10} strokeWidth={2} />
              <span>Telegram</span>
            </span>
          )}
          {turn.createdAt && <span className="t-num">{formatTime(turn.createdAt)}</span>}
        </div>
      </div>

      {/* Assistant / Execution Block */}
      <div className="space-y-3 pl-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <PegasAvatar size={20} />
          <span className="t-xs font-semibold" style={{ color: 'var(--ink)' }}>Pegas</span>
          {turn.dispatchMeta && (
            <span className="inline-flex items-center gap-1 t-xs t-mono" style={{ color: 'var(--ink-3)' }}>
              <Cpu size={11} strokeWidth={1.7} />
              <span>{turn.dispatchMeta}</span>
            </span>
          )}
          {turn.runs.length > 1 && (
            <span className="px-1.5 py-0.5 rounded-full t-xs" style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}>
              含审批续跑 ({turn.runs.length} 次运行)
            </span>
          )}
        </div>

        {rejectionFlow ? (
          <div className="space-y-4">
            {rejectionFlow.segments.map((seg) => {
              const showSegNotes = seg.notes.length > 0 && (!seg.isFinal || (!turn.summary && seg.decisions.some((d) => d.status === 'rejected')));
              const segLabel = seg.isFinal
                ? (durationLabel && rejectionFlow.segments.length === 1
                  ? `${durationLabel}${seg.activity.length > 0 ? ` · ${seg.activity.length} 步过程` : ''}`
                  : `查看续跑过程 (${seg.activity.length} 步)`)
                : `查看前序过程 (${seg.activity.length} 步)`;
              return (
                <div key={seg.id} className="space-y-3">
                  {seg.isFinal && isRunning && (
                    <div className="space-y-2.5">
                      <div className="inline-flex items-center gap-2 t-sm font-medium" style={{ color: 'var(--brand)' }}>
                        <Loader2 size={14} strokeWidth={1.8} className="animate-spin shrink-0" />
                        <span>正在执行中…</span>
                      </div>
                      {showInlineProcess && seg.activity.length > 0 && <LiveActivityStream entries={seg.activity} />}
                      {liveDelta && liveDelta.trim() && (
                        <div className="t-body leading-relaxed" style={{ color: 'var(--ink)' }}>
                          <MarkdownView text={liveDelta} />
                        </div>
                      )}
                    </div>
                  )}
                  {!(seg.isFinal && showInlineProcess) && seg.activity.length > 0 && (
                    <ProcessDisclosure label={segLabel} entries={seg.activity} />
                  )}
                  {showSegNotes && (
                    <div className="space-y-2.5 t-body leading-relaxed" style={{ color: 'var(--ink)' }}>
                      {seg.notes.map((note) => <MarkdownView key={note.id} text={note.text} />)}
                    </div>
                  )}
                  {seg.isFinal && turn.status === 'failed' && turn.errorMessage && !shownFailure && (
                    <div
                      className="rounded-[12px] border px-3.5 py-2.5 flex items-start gap-2 t-sm"
                      style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
                    >
                      <AlertCircle size={15} strokeWidth={1.8} className="shrink-0 mt-0.5" />
                      <div className="min-w-0 break-words">
                        <div>{turn.errorMessage}</div>
                        {turn.checkOutput && (
                          <details className="mt-2">
                            <summary className="cursor-pointer">查看检查输出</summary>
                            <pre className="mt-2 whitespace-pre-wrap break-all t-mono t-xs"><code>{turn.checkOutput}</code></pre>
                          </details>
                        )}
                      </div>
                    </div>
                  )}
                  {seg.isFinal && turn.summary && !shownResult && (
                    <div className="t-body leading-relaxed" style={{ color: 'var(--ink)' }}>
                      <InboxDeliveryContent text={turn.summary} eventId={previewEventId} />
                    </div>
                  )}
                  <TurnArtifactDisclosure taskId={taskId} artifacts={seg.artifacts} />
                  {seg.decisions.length > 0 && (
                    <ul aria-label="本轮审批记录" className="space-y-1.5 text-[var(--ink-2)]">
                      {seg.decisions.map((decision) => (
                        <ResolvedApprovalItem
                          key={decision.id}
                          decision={decision}
                          hideNote={Boolean(seg.rejectionMessage && decision.status === 'rejected')}
                        />
                      ))}
                    </ul>
                  )}
                  {seg.rejectionMessage && (
                    <div className="pt-1">
                      <FollowUpMessageRow message={seg.rejectionMessage} />
                    </div>
                  )}
                </div>
              );
            })}
            {rejectionFlow.remainingFollowUps.length > 0 && (
              <div className="space-y-2 pt-1">
                {rejectionFlow.remainingFollowUps.map((fu) => <FollowUpMessageRow key={fu.id} message={fu} />)}
              </div>
            )}
          </div>
        ) : (
          <>
            {isRunning && (
              <div className="space-y-2.5">
                <div className="inline-flex items-center gap-2 t-sm font-medium" style={{ color: 'var(--brand)' }}>
                  <Loader2 size={14} strokeWidth={1.8} className="animate-spin shrink-0" />
                  <span>正在执行中…</span>
                </div>
                {showInlineProcess && stepCount > 0 && <LiveActivityStream entries={turn.activity} />}
                {liveDelta && liveDelta.trim() && (
                  <div className="t-body leading-relaxed" style={{ color: 'var(--ink)' }}>
                    <MarkdownView text={liveDelta} />
                  </div>
                )}
              </div>
            )}
            {!showInlineProcess && triggerLabel && stepCount > 0 && (
              <div className="space-y-2.5">
                <button
                  type="button"
                  onClick={() => setProcessOpen((v) => !v)}
                  data-open={String(processOpen)}
                  className="disclosure-row inline-flex items-center gap-1.5 t-sm py-0.5"
                  aria-expanded={processOpen}
                >
                  <span>{triggerLabel}</span>
                  <span className="disclosure-chevron inline-flex items-center shrink-0">
                    <ChevronRight size={14} strokeWidth={1.7} />
                  </span>
                </button>
                {processOpen && (
                  <div className="pb-1">
                    <LiveActivityStream entries={turn.activity} />
                  </div>
                )}
              </div>
            )}

            {/* Error Banner if Failed */}
            {turn.status === 'failed' && turn.errorMessage && !shownFailure && (
              <div
                className="rounded-[12px] border px-3.5 py-2.5 flex items-start gap-2 t-sm"
                style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
              >
                <AlertCircle size={15} strokeWidth={1.8} className="shrink-0 mt-0.5" />
                <div className="min-w-0 break-words">
                  <div>{turn.errorMessage}</div>
                  {turn.checkOutput && (
                    <details className="mt-2">
                      <summary className="cursor-pointer">查看检查输出</summary>
                      <pre className="mt-2 whitespace-pre-wrap break-all t-mono t-xs"><code>{turn.checkOutput}</code></pre>
                    </details>
                  )}
                </div>
              </div>
            )}

            {/* Delivery Summary */}
            {turn.summary && !shownResult && (
              <div className="t-body leading-relaxed" style={{ color: 'var(--ink)' }}>
                <InboxDeliveryContent text={turn.summary} eventId={previewEventId} />
              </div>
            )}

            {/* Per-Turn Artifacts / Diffs (L0 -> L1 -> L2) */}
            <TurnArtifactDisclosure taskId={taskId} artifacts={artifacts} />

            {decisions.length > 0 && (
              <ul aria-label="本轮审批记录" className="space-y-1.5 text-[var(--ink-2)]">
                {decisions.map((decision) => <ResolvedApprovalItem key={decision.id} decision={decision} />)}
              </ul>
            )}

            {/* Live Steers & Queued Append Instructions attached to this Turn */}
            {turn.followUpMessages.length > 0 && (
              <div className="space-y-2 pt-1">
                {turn.followUpMessages.map((fu) => <FollowUpMessageRow key={fu.id} message={fu} />)}
              </div>
            )}
          </>
        )}
      </div>
    </article>
  );
});
