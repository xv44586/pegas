import { RememberProjectCheck } from './ProjectCheckRules.js';
import React, { useEffect, useRef, useState } from 'react';
import { Check, Loader2, ShieldAlert, Square, X } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import { ApiError, pegasApi, type PendingApprovalItem, type TaskDetailPayload } from '../../api/client.js';
import { InlineConversationApproval, isBoundOperationApproval } from './ConversationApprovals.js';
import { BudgetDecisionCard } from './BudgetDecisionCard.js';
import { isWorkspaceEditApproval, WorkspaceEditDecisionCard } from './WorkspaceEditDecisionCard.js';
import { cleanTaskTitle, stripInlineMarkdown } from './conversation-feed.js';
import { UNVERIFIED_APPROVAL_NOTICE, useApprovalAction } from './useApprovalAction.js';
import type { ThreadTurn } from './turn-aggregator.js';

const STATUS_META: Record<Task['status'], { label: string; color: string; bg: string; owner: string }> = {
  running: { label: '进行中', color: 'var(--brand)', bg: 'var(--brand-soft)', owner: 'Pegas 执行中' },
  queued: { label: '排队中', color: 'var(--brand)', bg: 'var(--brand-soft)', owner: '等待调度' },
  clarifying: { label: '待你补充', color: 'var(--warn)', bg: 'var(--warn-soft)', owner: '等你回复' },
  waiting_approval: { label: '待你拍板', color: 'var(--warn)', bg: 'var(--warn-soft)', owner: '等你审批' },
  waiting_continue: { label: '预算待续', color: 'var(--warn)', bg: 'var(--warn-soft)', owner: '等你确认续跑' },
  completed: { label: '已完成', color: 'var(--ok)', bg: 'var(--ok-soft)', owner: '可继续追问或验收' },
  failed: { label: '执行失败', color: 'var(--danger)', bg: 'var(--danger-soft)', owner: '需你介入或重试' },
  cancelled: { label: '已中止', color: 'var(--ink-3)', bg: 'var(--bg-soft)', owner: '可重新派发' },
};

export function selectFocusApproval(task: Task, approvals: PendingApprovalItem[], routingV3: boolean) {
  return approvals.find((approval) => {
    if (approval.taskId !== task.id) return false;
    if (!routingV3) return true;
    const expectedStatus = approval.actionKind === 'budget_override' ? 'waiting_continue' : 'waiting_approval';
    return task.status === expectedStatus && Boolean(task.activeRunId) && approval.runId === task.activeRunId;
  }) ?? null;
}

export function readFocusRunSummary(
  task: Task, detail: TaskDetailPayload | null, turns: ThreadTurn[], approval: PendingApprovalItem | null, routingV3: boolean,
) {
  const runId = task.activeRunId;
  const isRunning = task.status === 'running' || task.status === 'queued';
  const needsAnswer = task.status === 'clarifying';
  const activeTurn = turns.find((turn) => turn.primaryRun?.id === runId);
  const statusTurn = activeTurn ?? (routingV3 || isRunning ? null : turns[turns.length - 1]);
  const direction = activeTurn?.followUpMessages.findLast((message) => message.status === 'redirected');
  const progress = activeTurn?.activity.findLast((entry) => entry.kind === 'note' && entry.runId === runId);
  const liveProgress = isRunning && progress?.kind === 'note' ? progress.text : null;
  const headline = (needsAnswer ? '答复后从当前工作区继续。' : approval?.summary)
    || (routingV3 && liveProgress) || statusTurn?.errorMessage || statusTurn?.summary
    || liveProgress || direction?.content
    || (routingV3 && isRunning && (activeTurn?.primaryRun?.triggerInstruction?.trim() || activeTurn?.userText))
    || task.clarifiedGoal || task.intent;
  const currentDelivery = detail?.task.id === task.id && detail.currentDelivery?.runId === runId
    ? detail.currentDelivery : null;
  const currentDeliveryId = task.status === 'completed' && runId
    ? currentDelivery?.id ?? detail?.events.findLast((event) => event.kind === 'delivery_card' && event.taskId === task.id && event.runId === runId)?.id
      ?? (detail?.acceptanceRunId === runId ? `delivery:${runId}` : null)
    : null;
  const previousDelivery = routingV3 && !currentDeliveryId && detail?.task.activeRunId === runId ? detail?.previousDelivery : null;
  const previousTurn = previousDelivery && turns.find((turn) => turn.runs.some((run) => run.id === previousDelivery.runId));
  const deliveryLabel = previousTurn ? `查看第 ${previousTurn.index} 轮交付` : previousDelivery ? '查看上一份交付' : undefined;
  return { isRunning, needsAnswer, headline, deliveryId: currentDeliveryId ?? previousDelivery?.id ?? null,
    deliveryLabel, currentTurnIndex: routingV3 ? activeTurn?.index : undefined };
}

export interface TaskFocusStatusBannerProps {
  task: Task;
  projection?: import('./TaskUiIndicator.js').TaskProjection;
  acceptanceRunId?: string | null;
  turnCount: number;
  currentTurnIndex?: number;
  headline: string;
  archived: boolean;
  isRunning: boolean;
  recovery?: Pick<TaskDetailPayload, 'retryRunId' | 'cuaReview' | 'cuaSetup' | 'externalWriteReview'>;
  onRevise?: () => void;
  onOpenCuaSetup?: (trigger: HTMLButtonElement) => void;
  taskApproval: PendingApprovalItem | null;
  approvalRedirect?: React.ReactNode;
  onRefresh: () => void;
}

export const TaskFocusStatusBanner: React.FC<TaskFocusStatusBannerProps> = ({
  task,
  acceptanceRunId, projection,
  turnCount,
  currentTurnIndex,
  headline,
  archived,
  isRunning,
  recovery,
  onRevise,
  onOpenCuaSetup,
  taskApproval,
  approvalRedirect,
  onRefresh,
}) => {
  const { submittingId, notice: approvalFeedback, setNotice: setApprovalFeedback, resolve: resolveApprovalAction } = useApprovalAction(onRefresh);
  const resolving = Boolean(taskApproval && submittingId === taskApproval.id);
  const [runAction, setRunAction] = useState<'cancel' | 'retry' | 'review' | null>(null);
  const [runFeedback, setRunFeedback] = useState<string | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const [accepting, setAccepting] = useState(false);
  const [acceptanceFeedback, setAcceptanceFeedback] = useState<string | null>(null);
  const { retryRunId, cuaReview, cuaSetup, externalWriteReview } = recovery ?? {};
  const statusMeta = (STATUS_META[task.status] ?? { label: task.status, color: 'var(--ink-3)', bg: 'var(--bg-soft)', owner: 'Pegas' });
  const canAccept = !projection && !isRunning && !task.mergedAt && task.status === 'completed'
    && Boolean(acceptanceRunId && acceptanceRunId === task.activeRunId);
  const statusLabel = projection?.label ?? (task.mergedAt ? '已验收' : canAccept ? '待验收' : statusMeta.label);
  const ownerLabel = projection?.description ?? (task.mergedAt ? '新要求会创建后续事项'
    : task.status === 'completed' && acceptanceRunId === null ? '可继续追问' : statusMeta.owner);

  useEffect(() => {
    setApprovalFeedback(null);
  }, [taskApproval?.id]);

  const isBoundOperation = Boolean(taskApproval && isBoundOperationApproval(taskApproval.id));
  const isWorkspaceEdit = Boolean(taskApproval && isWorkspaceEditApproval(taskApproval.id));
  const isBudgetApproval = Boolean(
    taskApproval && taskApproval.actionKind === 'budget_override' && taskApproval.id.startsWith('budget:'),
  );
  const pendingReview = externalWriteReview ?? (cuaReview?.reviewed === false ? cuaReview : undefined);
  const reviewedCua = cuaReview?.reviewed && cuaReview.runId === task.activeRunId;
  const needsCuaSetup = cuaSetup && cuaSetup.runId === task.activeRunId && !pendingReview && !task.mergedAt
    && !taskApproval && !approvalRedirect && ['running', 'failed', 'completed'].includes(task.status);
  const inlineWorkspaceSummary = isWorkspaceEdit && currentTurnIndex !== undefined && task.status === 'waiting_approval'
    && taskApproval?.runId === task.activeRunId && taskApproval?.payloadDigest
    && taskApproval.operationTool !== null && !taskApproval.approvalLockMissing
    && headline === taskApproval.summary && !approvalRedirect && !pendingReview && !reviewedCua
    ? headline : undefined;
  const canReview = pendingReview && !isRunning && task.status !== 'queued';
  const showRecovery = projection?.reason !== 'interrupted' && task.status === 'failed' && !pendingReview && Boolean(onRevise);
  const canRetry = showRecovery && Boolean(retryRunId) && task.activeRunId === retryRunId;

  const handleCancel = async () => {
    if (runAction) return;
    setRunAction('cancel');
    setRunFeedback(null);
    try {
      await pegasApi.cancelTask(task.id, task.status === 'clarifying' ? task.activeRunId ?? undefined : undefined);
    } catch (err) {
      setRunFeedback(err instanceof Error ? err.message : '中止失败，请重试。');
    } finally {
      setRunAction(null);
      onRefresh();
    }
  };

  const handleRetry = async () => {
    if (runAction || !canRetry || !task.activeRunId) return;
    setRunAction('retry');
    setRunFeedback(null);
    try {
      await pegasApi.reopenTask(task.id, undefined, undefined, task.activeRunId, { requireRoutedReplay: true });
    } catch (err) {
      setRunFeedback(err instanceof Error ? err.message : '重试失败，请刷新后重试。');
    } finally {
      setRunAction(null);
      onRefresh();
    }
  };

  const handleReview = async (button: HTMLButtonElement) => {
    if (runAction || !pendingReview || !canReview) return;
    setRunAction('review');
    setRunFeedback(null);
    try {
      const confirm = externalWriteReview ? pegasApi.confirmExternalWriteReview : pegasApi.confirmCuaReview;
      await confirm(task.id, pendingReview.runId);
      if (document.activeElement === button) statusRef.current?.focus();
    } catch (err) {
      const cause = err instanceof ApiError ? err.cause : null;
      setRunFeedback(cause && typeof cause === 'object' && 'message' in cause && typeof cause.message === 'string'
        ? cause.message : '未能记录核对，请刷新后重试。');
    } finally {
      setRunAction(null);
      onRefresh();
    }
  };

  const handleAccept = async () => {
    if (!canAccept || !acceptanceRunId || accepting) return;
    setAccepting(true);
    setAcceptanceFeedback(null);
    try {
      await pegasApi.acceptTaskDelivery(task.id, acceptanceRunId);
      setAcceptanceFeedback('本轮交付已验收。');
    } catch (err) {
      setAcceptanceFeedback(err instanceof Error ? err.message : '验收失败，请刷新后重试。');
    } finally {
      setAccepting(false);
      onRefresh();
    }
  };

  const handleResolveApproval = async (decision: 'approved' | 'rejected') => {
    if (!taskApproval || resolving) return;
    await resolveApprovalAction(taskApproval.id, decision, { payloadDigest: taskApproval.payloadDigest });
  };

  const approvalCard = <>
      {taskApproval?.ruleScope && <RememberProjectCheck key={taskApproval.id + taskApproval.ruleScope.digest + taskApproval.payloadDigest} approval={taskApproval} onRefresh={onRefresh} />}
      {taskApproval && isBudgetApproval && (
        <BudgetDecisionCard
          approval={taskApproval}
          title={cleanTaskTitle(task.title)}
          onRefresh={onRefresh}
        />
      )}

      {taskApproval && isWorkspaceEdit && <WorkspaceEditDecisionCard key={taskApproval.id} approval={taskApproval}
        title={cleanTaskTitle(task.title)} decisionSummary={inlineWorkspaceSummary} onRefresh={onRefresh} />}

      {taskApproval && isBoundOperation && <InlineConversationApproval key={taskApproval.id} approval={taskApproval}
        task={task} onRefresh={onRefresh} />}

      {taskApproval && !isBudgetApproval && !isWorkspaceEdit && !isBoundOperation && (
        <div
          className="rounded-[14px] border p-3.5 space-y-2.5"
          style={{ background: 'var(--warn-soft)', borderColor: 'var(--warn-border)' }}
        >
          <div className="flex items-start gap-2">
            <ShieldAlert size={16} strokeWidth={1.9} style={{ color: 'var(--warn)' }} className="shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-1">
              <div className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>{taskApproval.summary}</div>
              {taskApproval.payloadPreview && (
                <pre
                  className="t-xs t-mono whitespace-pre-wrap break-all rounded-[8px] px-2.5 py-1.5"
                  style={{ background: 'var(--bg-surface)', color: 'var(--ink-2)' }}
                >
                  {taskApproval.payloadPreview}
                </pre>
              )}
              <div className="t-xs" style={{ color: 'var(--ink-3)' }}>
                {taskApproval.approvalLockMissing ? UNVERIFIED_APPROVAL_NOTICE : taskApproval.decisionContext?.impact || '批准后将在当前轮次继续执行；拒绝后本次操作不会执行并暂停当前事项。'}
              </div>
            </div>
          </div>
          {approvalFeedback && (
            <div className="t-xs font-medium" style={{ color: 'var(--warn)' }}>{approvalFeedback}</div>
          )}
          <div className="flex items-center gap-2">
            {!taskApproval.approvalLockMissing && (
              <button
                type="button"
                disabled={resolving}
                onClick={() => void handleResolveApproval('approved')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] t-xs font-semibold text-white tr-fast disabled:opacity-50"
                style={{ background: 'var(--brand)' }}
              >
                {resolving ? <Loader2 size={12} className="animate-spin" /> : <Check size={13} strokeWidth={2.2} />}
                <span>{taskApproval.actionKind === 'human_intervention' ? '继续执行' : '批准执行'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={resolving}
              onClick={() => void handleResolveApproval('rejected')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] btn-sec t-xs disabled:opacity-50"
            >
              <X size={13} strokeWidth={2} />
              <span>{taskApproval.actionKind === 'human_intervention' ? '中止任务' : '拒绝'}</span>
            </button>
          </div>
        </div>
      )}
  </>;

  return (
    <div className="space-y-3">
      {/* Compact 2-Line Task Status Strip (Codex Audit P2) */}
      <div
        className="rounded-[14px] border px-3.5 py-2.5 flex items-start justify-between gap-3"
        style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)' }}
      >
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="inline-flex items-center px-2 py-0.5 rounded-full t-xs font-semibold"
              style={projection ? { color: projection.state === 'blocked' ? 'var(--warn)' : projection.state === 'running' ? 'var(--brand)' : 'var(--ink-2)' } : { background: statusMeta.bg, color: statusMeta.color }}
            >
              {pendingReview && !isRunning ? '操作待核对' : statusLabel}
            </span>
            <span className="t-xs" style={{ color: 'var(--ink-3)' }}>
              {canReview ? (externalWriteReview ? '等你检查外部服务' : '等你检查计算器') : ownerLabel}
              {currentTurnIndex ? ` · 第 ${currentTurnIndex} 轮` : ` · 共 ${turnCount} 轮`}
            </span>
            {archived && (
              <span className="t-xs px-1.5 py-0.5 rounded" style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}>
                已归档
              </span>
            )}
          </div>
          {!inlineWorkspaceSummary && (
            <p ref={statusRef} tabIndex={-1} className="t-sm line-clamp-2" style={{ color: 'var(--ink-2)' }}>
              {pendingReview && !isRunning ? (externalWriteReview ? `请在目标服务核对 ${externalWriteReview.tool} 的实际结果。Pegas 不会自动重发。`
                : '请检查计算器中的结果。若窗口已关闭，可确认结束该次核对。')
                : reviewedCua ? '已记录计算器操作核对。你可以决定是否重试。' : stripInlineMarkdown(headline)}
            </p>
          )}
          {canReview && externalWriteReview && <p className="t-xs break-all" style={{ color: 'var(--ink-3)' }}>目标 {externalWriteReview.destination}</p>}
          {runFeedback && <p role="status" className="t-xs" style={{ color: 'var(--danger)' }}>{runFeedback}</p>}
          <div role="status" className="t-xs" style={{ color: 'var(--ink-2)' }}>{acceptanceFeedback}</div>
        </div>
        {canAccept && (
          <button type="button" aria-disabled={accepting} onClick={() => void handleAccept()}
            className="inline-flex min-h-8 items-center px-3 rounded-[8px] btn-brand t-xs shrink-0">
            {accepting ? '验收中…' : '验收'}
          </button>
        )}
        {canRetry && (
          <button type="button" disabled={Boolean(runAction)} onClick={() => void handleRetry()}
            className="inline-flex min-h-8 items-center px-3 rounded-lg btn-brand t-xs shrink-0">
            {runAction === 'retry' ? '重试中…' : '重试本轮'}
          </button>
        )}
        {canReview && (
          <button type="button" aria-disabled={Boolean(runAction)} onClick={event => void handleReview(event.currentTarget)}
            className="inline-flex min-h-8 items-center px-3 rounded-lg btn-sec t-xs shrink-0">
            {runAction === 'review' ? '确认中…' : externalWriteReview ? '我已核对结果' : '结束核对'}
          </button>
        )}
        {showRecovery && !canRetry && (
          <button type="button" onClick={onRevise} className="min-h-8 shrink-0 rounded-lg btn-sec px-3 t-xs">
            补充指令后重试
          </button>
        )}
        {(isRunning || task.status === 'clarifying') && (
          <button
            type="button"
            disabled={Boolean(runAction)}
            onClick={() => void handleCancel()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] btn-sec t-xs shrink-0 disabled:opacity-50"
            style={{ color: 'var(--danger)' }}
          >
            {runAction === 'cancel' ? <Loader2 size={11} className="animate-spin" /> : <Square size={11} strokeWidth={2} />}
            <span>中止</span>
          </button>
        )}
      </div>

      {needsCuaSetup && (
        <div className="flex flex-wrap items-center gap-2 text-[var(--ink-2)]">
          <p className="t-sm">桌面操控需要开启 CuaDriver 的辅助功能权限。{!onOpenCuaSetup && '请在运行 Pegas 的本机桌面检查。'}</p>
          {onOpenCuaSetup && (
            <button type="button" className="btn-sec rounded-lg px-3 py-1.5 t-sm" onClick={(event) => onOpenCuaSetup(event.currentTarget)}>检查桌面操控权限</button>
          )}
        </div>
      )}

      {/* Inline Decision Card when Blocked: reuse BudgetDecisionCard for budget_override */}
      {approvalRedirect}
      {approvalRedirect && taskApproval ? (
        <details className="t-sm">
          <summary className="cursor-pointer">查看原审批（仍有效）</summary>
          <div className="mt-2">{approvalCard}</div>
        </details>
      ) : approvalCard}
    </div>
  );
};
