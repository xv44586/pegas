import React from 'react';
import { Archive, ArchiveRestore, ArrowLeft, MailOpen } from 'lucide-react';
import { ApiError, pegasApi } from '../../api/client.js';
import { BudgetDecisionCard } from './BudgetDecisionCard.js';
import { UNVERIFIED_APPROVAL_NOTICE } from './useApprovalAction.js';
import { InlineConversationApproval, isBoundOperationApproval } from './ConversationApprovals.js';
import { DecisionCard } from './DecisionCard.js';
import { isWorkspaceEditApproval, WorkspaceEditDecisionCard } from './WorkspaceEditDecisionCard.js';
import { InboxDeliveryContent } from './InboxDeliveryContent.js';
import { taskStatusLabel } from './DotMatrixLoader.js';
import {
  outboxKindLabel,
  inboxPreview,
  isReminderNotification,
  type InboxActionEntry,
  type InboxOutboxThread,
} from './inbox-model.js';

export interface InboxDetailPaneProps {
  activeItem: InboxActionEntry | InboxOutboxThread | null;
  busy: boolean;
  actionError?: string | null;
  formatTime: (iso: string) => string;
  onBack?: () => void;
  onThreadAction: (action: 'read' | 'unread' | 'archive' | 'unarchive', ids: string[]) => void;
  onOpenTask: (taskId: string, deliveryId?: string) => void;
  onRefresh: () => void;
}

export const InboxDetailPane: React.FC<InboxDetailPaneProps> = ({
  activeItem,
  busy,
  actionError,
  formatTime,
  onBack,
  onThreadAction,
  onOpenTask,
  onRefresh,
}) => {
  if (!activeItem) {
    return (
      <div className="h-full flex items-center justify-center t-sm" style={{ color: 'var(--ink-3)' }}>
        选择左侧条目查看详情并处理
      </div>
    );
  }

  const backButton = onBack ? (
    <button
      type="button"
      onClick={onBack}
      className="md:hidden btn-sec px-3 py-1 t-sm inline-flex items-center gap-1 mb-3"
    >
      <ArrowLeft size={13} strokeWidth={1.7} /> 返回列表
    </button>
  ) : null;

  if ('approval' in activeItem) {
    return (
      <div className="max-w-[680px] space-y-4">
        {backButton}
        {isBoundOperationApproval(activeItem.approval.id) ? (
          <InlineConversationApproval key={activeItem.id} approval={activeItem.approval} task={activeItem.task ?? undefined}
            onRefresh={onRefresh} onOpenTask={(task) => onOpenTask(task.id)} />
        ) : isWorkspaceEditApproval(activeItem.approval.id) ? (
          <WorkspaceEditDecisionCard key={activeItem.id} approval={activeItem.approval} title={activeItem.title} onRefresh={onRefresh}
            onOpenArchive={activeItem.task ? () => onOpenTask(activeItem.task!.id) : undefined} />
        ) : activeItem.approval.actionKind === 'budget_override' && activeItem.approval.id.startsWith('budget:') ? (
          <BudgetDecisionCard
            key={activeItem.id}
            approval={activeItem.approval}
            title={activeItem.title}
            onRefresh={onRefresh}
            onOpenArchive={activeItem.task ? () => onOpenTask(activeItem.task!.id) : undefined}
          />
        ) : (
          <DecisionCard
            key={activeItem.id}
            badge={activeItem.approval.actionKind === 'human_intervention' ? '需要人工介入' : '待你授权'}
            title={activeItem.title}
            meta={activeItem.task ? activeItem.task.executorId : activeItem.approval.actionKind}
            decisionContext={activeItem.approval.decisionContext}
            fallbackBackground={activeItem.approval.summary}
            fallbackDecision={activeItem.approval.summary}
            fallbackImpact="批准后将从断点自动续跑；拒绝将拦截或中止当前任务。"
            fields={activeItem.approval.approvalLockMissing ? <p className="t-sm">{UNVERIFIED_APPROVAL_NOTICE}</p> : undefined}
            rawCommand={activeItem.approval.payloadPreview}
            notePlaceholder={
              activeItem.approval.actionKind === 'human_intervention'
                ? '补充说明或处理结果后点击继续（可选）…'
                : undefined
            }
            actions={[
              ...(activeItem.approval.approvalLockMissing ? [] : [{
                id: 'approve',
                label: activeItem.approval.actionKind === 'human_intervention' ? '继续执行' : '批准执行',
                variant: 'primary' as const,
                onClick: async (note?: string) => {
                  try {
                    await pegasApi.resolveApproval(activeItem.approval.id, 'approved', note, activeItem.approval.payloadDigest);
                    onRefresh();
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : '';
                    if (err instanceof ApiError && err.code === 'approval_lock_missing') {
                      onRefresh();
                      throw new Error(UNVERIFIED_APPROVAL_NOTICE);
                    }
                    if (/approval_payload_drift/i.test(msg)) {
                      onRefresh();
                      throw new Error('审批内容已发生变化（参数漂移），已刷新最新内容，请重新核对后再决定。');
                    }
                    if (/404/.test(msg) || (/409/.test(msg) && !/daily_budget_reached/i.test(msg))) { onRefresh(); return; }
                    throw err;
                  }
                },
              }]),
              {
                id: 'reject',
                label: activeItem.approval.actionKind === 'human_intervention' ? '中止任务' : '拒绝',
                variant: 'danger',
                onClick: async (note) => {
                  try {
                    await pegasApi.resolveApproval(activeItem.approval.id, 'rejected', note, activeItem.approval.payloadDigest);
                    onRefresh();
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : '';
                    if (/approval_payload_drift/i.test(msg)) {
                      onRefresh();
                      throw new Error('审批内容已发生变化（参数漂移），已刷新最新内容，请重新核对后再决定。');
                    }
                    if (/404/.test(msg) || (/409/.test(msg) && !/daily_budget_reached/i.test(msg))) { onRefresh(); return; }
                    throw err;
                  }
                },
              },
            ]}
            onOpenArchive={activeItem.task ? () => onOpenTask(activeItem.task!.id) : undefined}
          />
        )}
      </div>
    );
  }

  if ('kind' in activeItem && activeItem.kind === 'failed') {
    return (
      <div className="max-w-[680px] space-y-4">
        {backButton}
        <DecisionCard
          key={activeItem.id}
          badge="执行失败"
          decisionContext={{ background: activeItem.subtitle, decision: '任务上次运行失败，可重新派发或进入聚焦查看具体报错。', impact: '点击重新运行将启动新一轮执行；也可先进入聚焦补充说明后再继续。', riskLevel: 'high', options: ['重新运行', '进入聚焦查看'] }}
          title={activeItem.task.title}
          meta={`${activeItem.task.executorId} · ${taskStatusLabel(activeItem.task.status)}`}
          fallbackBackground={activeItem.subtitle}
          fallbackDecision="任务上次运行失败，可重新派发或进入聚焦查看具体报错。"
          fallbackImpact="点击重新运行将启动新一轮执行；也可先进入聚焦补充说明后再继续。"
          actions={[
            {
              id: 'retry',
              label: '重新运行',
              variant: 'primary',
              onClick: async () => {
                try {
                  await pegasApi.reopenTask(activeItem.task.id, undefined, undefined, activeItem.task.activeRunId ?? '');
                  onRefresh();
                } catch (err) {
                  if (err instanceof Error && /404|409/.test(err.message)) { onRefresh(); return; }
                  throw err;
                }
              },
            },
          ]}
          onOpenArchive={() => onOpenTask(activeItem.task.id)}
        />
      </div>
    );
  }

  if ('kind' in activeItem && activeItem.kind === 'clarifying') {
    return (
      <div className="max-w-[680px] space-y-4">
        {backButton}
        <DecisionCard
          key={activeItem.id}
          badge="待补充说明"
          decisionContext={{ background: activeItem.subtitle, decision: '任务需要你补充细节后才能继续推进。', impact: '点击下方进入事项聚焦视图，回复补充说明后任务会自动继续。', riskLevel: 'medium', options: ['进入聚焦回复'] }}
          title={activeItem.task.title}
          meta={`${activeItem.task.executorId} · ${taskStatusLabel(activeItem.task.status)}`}
          fallbackBackground={activeItem.subtitle}
          fallbackDecision="任务需要你补充细节后才能继续推进。"
          fallbackImpact="点击下方进入事项聚焦视图，回复补充说明后任务会自动继续。"
          actions={[
            {
              id: 'focus',
              label: '进入聚焦回复',
              variant: 'primary',
              onClick: async () => { onOpenTask(activeItem.task.id); },
            },
          ]}
          onOpenArchive={() => onOpenTask(activeItem.task.id)}
        />
      </div>
    );
  }

  if ('liveness' in activeItem) {
    return (
      <div className="max-w-[680px] space-y-4">
        {backButton}
        <DecisionCard
          key={activeItem.id}
          badge="Watchdog 告警"
          title={activeItem.task.title}
          meta={`${activeItem.task.executorId} · 已静默 ${activeItem.liveness.lastActivityAgoSec}s`}
          fallbackBackground={`任务已运行 ${Math.floor(activeItem.liveness.elapsedSec / 60)} 分钟，卡在「${activeItem.liveness.currentPhase}」，进程${activeItem.liveness.processAlive ? '存活但无输出' : '已失联'}。`}
          fallbackDecision="请选择如何恢复该后台任务"
          fallbackImpact="选择「继续等待 5 分钟」不中断当前进程；重跑将终止旧进程并基于已有上下文重新执行。"
          rawCommand={activeItem.liveness.tailPreview || undefined}
          actions={[
            { id: 'wait', label: '继续等待 5 分钟', variant: 'secondary', onClick: async () => { await pegasApi.probeTask(activeItem.task.id); onRefresh(); } },
            { id: 'retry', label: '中止并重跑', variant: 'primary', onClick: async () => { await pegasApi.reopenTask(activeItem.task.id); onRefresh(); } },
            { id: 'builtin', label: 'builtin 兜底', variant: 'secondary', onClick: async () => { await pegasApi.reopenTask(activeItem.task.id, undefined, 'builtin'); onRefresh(); } },
          ]}
          onOpenArchive={() => onOpenTask(activeItem.task.id)}
        />
      </div>
    );
  }

  return (
    <div className="max-w-[680px] space-y-4">
      {backButton}
      {actionError && (
        <div className="rounded-[12px] px-3.5 py-2 t-sm" style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}>
          操作失败：{actionError}
        </div>
      )}
      <div className="studio-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                style={
                  activeItem.category === 'alert'
                    ? { background: 'var(--warn-soft)', color: 'var(--warn)' }
                    : { background: 'var(--bg-soft)', color: 'var(--brand)' }
                }
              >
                {outboxKindLabel(activeItem.latest.kind)}
              </span>
              {activeItem.task && (
                <span className="px-2 py-0.5 rounded-full text-[11px] studio-well" style={{ color: 'var(--ink-2)' }}>
                  {taskStatusLabel(activeItem.task.status)}
                </span>
              )}
              {activeItem.alertCount > 0 && activeItem.latest.kind !== 'system_alert' && (
                <span className="text-[11px]" style={{ color: 'var(--warn)' }}>
                  曾有 {activeItem.alertCount} 次 Watchdog 告警
                </span>
              )}
            </div>
            <h2 className="t-heading m-0" style={{ color: 'var(--ink)' }}>
              {activeItem.title}
            </h2>
            <div className="t-sm t-num" style={{ color: 'var(--ink-3)' }}>
              {formatTime(activeItem.at)}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!activeItem.isArchived ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => onThreadAction('archive', activeItem.messageIds)}
                className="btn-sec px-3 py-1 t-sm inline-flex items-center gap-1"
              >
                <Archive size={13} strokeWidth={1.6} /> 归档
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => onThreadAction('unarchive', activeItem.messageIds)}
                className="btn-sec px-3 py-1 t-sm inline-flex items-center gap-1"
              >
                <ArchiveRestore size={13} strokeWidth={1.6} /> 移回未读
              </button>
            )}
            {!activeItem.hasUnread && !activeItem.isArchived && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onThreadAction('unread', [activeItem.latest.id])}
                className="btn-sec px-3 py-1 t-sm inline-flex items-center gap-1"
              >
                <MailOpen size={13} strokeWidth={1.6} /> 标为未读
              </button>
            )}
            {activeItem.taskId && (
              <button
                type="button"
                onClick={() => onOpenTask(activeItem.taskId!, activeItem.latest.kind === 'delivery_card'
                  ? activeItem.latest.timelineEventId ?? undefined
                  : undefined)}
                className="btn-ink px-3 py-1 t-sm"
              >
                {activeItem.latest.kind === 'delivery_card' && activeItem.latest.timelineEventId ? '查看这轮交付' : '打开事项'}
              </button>
            )}
          </div>
        </div>

        <div className="t-body pt-1" style={{ color: 'var(--ink)' }}>
          {isReminderNotification(activeItem.latest) ? (
            <p className="whitespace-pre-wrap break-words">{activeItem.latest.summaryText}</p>
          ) : <InboxDeliveryContent
            key={activeItem.latest.id}
            text={activeItem.latest.payload.markdown || activeItem.latest.summaryText}
            eventId={activeItem.latest.kind === 'delivery_card' ? activeItem.latest.timelineEventId ?? undefined : undefined}
          />}
        </div>
      </div>

      {activeItem.messages.length > 1 && (
        <div className="studio-card p-4 space-y-3">
          <div className="t-sm font-semibold" style={{ color: 'var(--ink-2)' }}>
            同任务通知时间线（共 {activeItem.messages.length} 条）
          </div>
          <div className="space-y-2.5">
            {activeItem.messages.map((m) => (
              <div key={m.id} className="studio-well p-3 space-y-1">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="font-semibold" style={{ color: m.kind === 'system_alert' ? 'var(--warn)' : 'var(--ink-2)' }}>
                    {outboxKindLabel(m.kind)}
                  </span>
                  <span className="t-num" style={{ color: 'var(--ink-3)' }}>{formatTime(m.createdAt)}</span>
                </div>
                <p className="t-sm line-clamp-3">{inboxPreview(m)}</p>
                {m.id !== activeItem.latest.id && m.kind === 'delivery_card' && m.taskId && m.timelineEventId && (
                  <button type="button" className="t-sm font-medium hover:underline"
                    onClick={() => onOpenTask(m.taskId!, m.timelineEventId!)}>
                    查看这轮交付
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
