import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, ShieldAlert } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import type { PendingApprovalItem } from '../../api/client.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { UNVERIFIED_APPROVAL_NOTICE, useApprovalAction } from './useApprovalAction.js';
import { InlineConversationApproval, isBoundOperationApproval } from './ConversationApprovals.js';
import { isWorkspaceEditApproval, WorkspaceEditDecisionCard } from './WorkspaceEditDecisionCard.js';

export interface LiveActionTrayProps {
  approvals: PendingApprovalItem[];
  tasks: Task[];
  composerFocused?: boolean;
  onFocusTask: (task: Task) => void;
  onRefresh: () => void;
}

function defaultImpactText(actionKind: string): string {
  if (actionKind === 'human_intervention') return '批准后继续执行当前任务；中止后任务将停止推进。';
  if (actionKind === 'budget_override') return '可选择接受当前成果、缩小范围或追加步数继续执行。';
  return '批准后将按授权范围继续推进；拒绝后该操作会被拦截并交由任务收敛。';
}

export const LiveActionTray: React.FC<LiveActionTrayProps> = ({
  approvals,
  tasks,
  composerFocused = false,
  onFocusTask,
  onRefresh,
}) => {
  // Bind expansion to an exact approvalId so another approval can never silently replace an expanded card
  const [expandedApprovalId, setExpandedApprovalId] = useState<string | null>(null);
  const [snoozedIds, setSnoozedIds] = useState<Set<string>>(() => new Set());
  const { submittingId, notice: statusNotice, setNotice: setStatusNotice, resolve: resolveApprovalAction } = useApprovalAction(onRefresh);
  const prevFocusedRef = useRef(composerFocused);

  // Prune stale snoozedIds when approvals resolve or expire elsewhere.
  useEffect(() => {
    const activeIds = new Set(approvals.map((a) => a.id));
    setSnoozedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (activeIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [approvals]);

  const visibleApprovals = approvals.filter((a) => !snoozedIds.has(a.id));
  const current = visibleApprovals[0] ?? null;
  const currentId = current?.id ?? null;
  const expanded = Boolean(currentId && expandedApprovalId === currentId);

  // Reset notice cleanly whenever the active approval changes or clears.
  useEffect(() => {
    setStatusNotice(null);
    if (!currentId || (expandedApprovalId && expandedApprovalId !== currentId)) {
      setExpandedApprovalId(null);
    }
  }, [currentId, expandedApprovalId]);

  // Collapse tray to 1-line bar only on false -> true composer focus transition.
  useEffect(() => {
    if (!prevFocusedRef.current && composerFocused) {
      setExpandedApprovalId(null);
    }
    prevFocusedRef.current = composerFocused;
  }, [composerFocused]);

  if (!current) return null;

  const linkedTask = tasks.find((t) => t.id === current.taskId);
  const title = linkedTask ? cleanTaskTitle(linkedTask.title) : current.actionKind;
  const isBudget = current.actionKind === 'budget_override' && current.id.startsWith('budget:');
  const isHumanIntervention = current.actionKind === 'human_intervention';
  const busy = submittingId === current.id;
  const impactText = current.decisionContext?.impact || defaultImpactText(current.actionKind);
  const rawOperation = (current.decisionContext?.rawDetail || current.payloadPreview || '').trim();

  const toggleExpand = () => {
    setExpandedApprovalId((prev) => (prev === current.id ? null : current.id));
  };

  const handleResolve = async (approvalId: string, decision: 'approved' | 'rejected', payloadDigest?: string) => {
    if (busy || isBudget || expandedApprovalId !== approvalId) return;
    await resolveApprovalAction(approvalId, decision, {
      payloadDigest,
      onSuccess: () => setExpandedApprovalId(null),
    });
  };

  const handleSnooze = () => {
    setSnoozedIds((prev) => {
      const next = new Set(prev);
      next.add(current.id);
      return next;
    });
    setExpandedApprovalId(null);
  };

  return (
    <div className="max-w-[740px] mx-auto pb-1.5" data-testid="live-action-tray">
      <div
        className="rounded-[14px] px-3 py-2 tr-fast"
        style={{
          background: 'var(--warn-soft)',
          border: '1px solid var(--warn-border)',
          boxShadow: 'var(--shadow-card)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={toggleExpand}
            className="flex items-center gap-2 min-w-0 flex-1 text-left"
          >
            <ShieldAlert size={14} strokeWidth={1.8} style={{ color: 'var(--warn)' }} className="shrink-0" />
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0"
              style={{ background: 'var(--warn)', color: '#FFFFFF' }}
            >
              待你拍板{visibleApprovals.length > 1 ? ` (1/${visibleApprovals.length})` : ''}
            </span>
            <span className="t-xs font-semibold truncate" style={{ color: 'var(--ink)' }}>{title}</span>
            {!expanded && (
              <span className="hidden sm:inline t-xs truncate" style={{ color: 'var(--ink-2)' }}>
                · {current.decisionContext?.decision || current.summary}
              </span>
            )}
          </button>

          <div className="flex items-center gap-1.5 shrink-0 t-xs">
            {linkedTask && (
              <button
                type="button"
                onClick={() => onFocusTask(linkedTask)}
                className="px-2 py-0.5 rounded-full hover-soft font-medium"
                style={{ color: 'var(--ink)' }}
              >
                详情
              </button>
            )}
            <button
              type="button"
              onClick={handleSnooze}
              className="px-2 py-0.5 rounded-full hover-soft"
              style={{ color: 'var(--ink-2)' }}
              title="暂收本条提示（收件箱仍保留待处理）"
            >
              稍后
            </button>
            <button
              type="button"
              onClick={toggleExpand}
              className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full btn-sec font-medium"
              aria-expanded={expanded}
            >
              <span>{expanded ? '收起' : '处理'}</span>
              {expanded ? <ChevronDown size={12} strokeWidth={1.8} /> : <ChevronUp size={12} strokeWidth={1.8} />}
            </button>
          </div>
        </div>

        {expanded && isWorkspaceEditApproval(current.id) && <WorkspaceEditDecisionCard key={current.id} approval={current} title={title} onRefresh={onRefresh} />}
        {expanded && isBoundOperationApproval(current.id) && <InlineConversationApproval key={current.id}
          approval={current} task={linkedTask} onRefresh={onRefresh} onOpenTask={onFocusTask} />}
        {expanded && !isWorkspaceEditApproval(current.id) && !isBoundOperationApproval(current.id) && (
          <div className="mt-2.5 pt-2.5 border-t space-y-2" style={{ borderColor: 'var(--warn-border)' }}>
            <div className="t-sm font-medium whitespace-pre-wrap break-words" style={{ color: 'var(--ink)' }}>
              {current.decisionContext?.decision || current.summary}
            </div>
            {rawOperation && (
              <pre
                className="t-xs t-mono whitespace-pre-wrap break-all rounded-[8px] px-2.5 py-2 max-h-40 overflow-y-auto clean-scroll border"
                style={{ background: 'var(--bg-surface)', color: 'var(--ink)', borderColor: 'var(--border)' }}
              >
                {rawOperation}
              </pre>
            )}
            <div className="t-xs" style={{ color: 'var(--ink-2)' }}>
              {current.approvalLockMissing ? UNVERIFIED_APPROVAL_NOTICE : impactText}
            </div>
            {statusNotice && (
              <div className="t-xs font-medium" style={{ color: 'var(--danger)' }}>{statusNotice}</div>
            )}
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              {isBudget ? (
                <button
                  type="button"
                  onClick={() => (linkedTask ? onFocusTask(linkedTask) : onRefresh())}
                  className="px-3.5 py-1 btn-ink t-xs font-medium"
                >
                  {linkedTask ? '前往处理预算续跑' : '刷新同步预算任务'}
                </button>
              ) : (
                <>
                  {!current.approvalLockMissing && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleResolve(current.id, 'approved', current.payloadDigest)}
                      className="px-3.5 py-1 btn-ink t-xs font-medium disabled:opacity-50"
                    >
                      {busy ? '处理中…' : isHumanIntervention ? '继续执行' : '批准并继续'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleResolve(current.id, 'rejected', current.payloadDigest)}
                    className="px-3 py-1 btn-sec t-xs font-medium disabled:opacity-50"
                    style={{ color: 'var(--danger)' }}
                  >
                    {isHumanIntervention ? '中止任务' : '拒绝'}
                  </button>
                </>
              )}
              <span className="t-xs t-mono ml-auto" style={{ color: 'var(--ink-3)' }}>
                #{current.id.slice(0, 12)}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
