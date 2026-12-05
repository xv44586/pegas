import { ReminderApprovalPrefix, ReminderDraftSchema, type Task } from '@pegas/contracts';
import { ApiError, pegasApi, type PendingApprovalItem } from '../../api/client.js';
import { BudgetDecisionCard } from './BudgetDecisionCard.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { DecisionCard, type DecisionAction } from './DecisionCard.js';
import { approvalSourceLabel, isWorkspaceEditApproval, WorkspaceEditDecisionCard } from './WorkspaceEditDecisionCard.js';

export const isBoundOperationApproval = (id: string) => id.startsWith('project-command:') || id.startsWith('mcp-write:') || id.startsWith(ReminderApprovalPrefix);

function readReminderPreview(value: string) {
  try {
    const parsed = ReminderDraftSchema.safeParse(JSON.parse(value));
    if (parsed.success) return parsed.data;
  } catch { return undefined; }
}

export function InlineConversationApproval({ approval, task, onOpenTask, onRefresh }: {
  approval: PendingApprovalItem; task?: Task; onOpenTask?: (task: Task) => void; onRefresh: () => void;
}) {
  const title = task ? cleanTaskTitle(task.title) : '事项待确认';
  const openTask = task && onOpenTask ? () => onOpenTask(task) : undefined;
  if (isWorkspaceEditApproval(approval.id)) {
    return <WorkspaceEditDecisionCard approval={approval} title={title} onRefresh={onRefresh} onOpenArchive={openTask} />;
  }
  if (approval.actionKind === 'budget_override') {
    return <BudgetDecisionCard approval={approval} title={title} onRefresh={onRefresh} onOpenArchive={openTask} />;
  }
  const human = approval.actionKind === 'human_intervention';
  const reminder = approval.id.startsWith(ReminderApprovalPrefix);
  const draft = reminder ? readReminderPreview(approval.payloadPreview) : undefined;
  const followUp = draft?.channel === 'task';
  const decide = async (decision: 'approved' | 'rejected', note?: string) => {
    try {
      await pegasApi.resolveApproval(approval.id, decision, note, approval.payloadDigest);
      onRefresh();
    } catch (error) {
      if (error instanceof ApiError && [404, 409].includes(error.status)) onRefresh();
      throw error;
    }
  };
  const actions: DecisionAction[] = [];
  if (approval.payloadDigest && !approval.approvalLockMissing && (!reminder || draft)) {
    actions.push({ id: 'approve', label: followUp ? '安排跟进' : reminder ? '创建提醒' : human ? '继续执行' : '批准执行', variant: 'primary', onClick: (note) => decide('approved', note) });
  }
  actions.push({ id: 'reject', label: '附理由拒绝', variant: 'secondary', onClick: (note) => {
    if (!note) throw new Error('请填写拒绝理由。');
    return decide('rejected', note);
  } }, { id: 'abort', label: '中止事项', variant: 'danger', onClick: () => decide('rejected') });
  return <DecisionCard
    badge={followUp ? '后台跟进待批准' : reminder ? '定时提醒待批准' : human ? '需要人工介入' : '待批准'}
    title={title}
    meta={approvalSourceLabel(approval)}
    decisionContext={reminder ? undefined : approval.decisionContext}
    fallbackBackground=""
    fallbackDecision={reminder ? draft?.text ?? '无法核对原安排。' : approval.summary}
    fallbackImpact={approval.approvalLockMissing
      ? '缺少可验证的操作摘要。请中止后重新发起事项。'
      : followUp ? '批准后到时会创建一个关联的后台事项。附理由拒绝可继续调整。'
        : reminder ? '批准后保存这条提醒。附理由拒绝可继续调整。' : '批准后执行已核对的操作。拒绝或中止将结束该事项。'}
    fields={draft && <p className="t-sm break-words">
      <time dateTime={draft.at} title={draft.at}>{new Date(draft.at).toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
      })}</time> · {draft.channel === 'task' ? '关联后台事项' : draft.channel === 'telegram' ? `收件箱和 Telegram 私聊（用户 ${draft.recipient.ownerId}）` : '收件箱'}
    </p>}
    rawCommand={reminder ? undefined : approval.payloadPreview}
    previewLabel={approval.id.startsWith('mcp-write:') ? '查看完整目标和参数' : undefined}
    noteLabel="拒绝理由"
    deferRejectionNote
    actions={actions}
    onOpenArchive={openTask}
  />;
}
