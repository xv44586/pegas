import { getApprovalLock, hasApprovalBidiControls, verifyApprovalLock } from '../../domain/approval-lock.js';
import { PrivacyMasker } from '../../domain/privacy-masker.js';
import { isProjectCommandApproval } from '../../executor/project-command-approval.js';
import { isWorkspaceEditApproval } from '../../executor/workspace-approval.js';
import { isExternalWriteApproval } from '../../mcp/external-write-approval.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';
import { ReminderDraftSchema } from '@pegas/contracts';
import { isReminderApproval } from '../../executor/reminder-approval.js';

const masker = new PrivacyMasker();
export const telegramApprovalReviewKey = (externalMessageId: string) => `telegram.approval.review.${externalMessageId}`;
export interface TelegramApprovalReview { approvalId: string; taskId: string; runId: string; digest: string }

export const isTelegramReviewApproval = (id: string) => isWorkspaceEditApproval(id) || isProjectCommandApproval(id) || isExternalWriteApproval(id) || isReminderApproval(id);
export const telegramApprovalSubject = (id?: string | null) => !id ? '修改' : isReminderApproval(id) ? '提醒'
  : isExternalWriteApproval(id) ? '操作' : isProjectCommandApproval(id) ? '检查' : '修改';

export function formatTelegramApproval(ops: OpsRepository, approvalId: string | null, account?: string): { text: string; review?: TelegramApprovalReview } {
  const approval = approvalId && isTelegramReviewApproval(approvalId) ? ops.getApproval(approvalId) : null;
  const lock = approval && getApprovalLock(ops, approval.id);
  const subject = telegramApprovalSubject(approvalId ?? undefined);
  const desktop = { text: `请在桌面核对完整${subject}后批准。` };
  if (!approval || !lock) return desktop;
  if (approval.status !== 'pending') return { text: '这项审批已经处理。请查看事项当前状态。' };
  if (!verifyApprovalLock(ops, approval).ok) return desktop;
  try {
    const preview = JSON.parse(approval.payloadPreview) as Record<string, unknown>;
    let text: string;
    if (isReminderApproval(approval.id)) {
      const draft = ReminderDraftSchema.safeParse(preview);
      if (!draft.success || !account || draft.data.recipient?.account !== account || hasApprovalBidiControls(draft.data.text)) return desktop;
      const channel = draft.data.channel === 'telegram' ? `收件箱和 Telegram 私聊（用户 ${draft.data.recipient.ownerId}）` : '收件箱';
      text = draft.data.channel === 'task'
        ? `后台跟进：${draft.data.text}\n时间：${draft.data.at}\n届时会创建一个关联的后台事项。\n\n核对后可回复这条消息「批准」。`
        : `提醒内容：${draft.data.text}\n时间：${draft.data.at}\n送达：${channel}\n\n核对后可回复这条消息「批准」。`;
    } else if (isProjectCommandApproval(approval.id)) {
      const raw = approval.decisionContext?.rawDetail;
      if (!raw || typeof preview.sourceDigest !== 'string' || hasApprovalBidiControls(raw)) return desktop;
      text = `项目检查\n${raw}\n\n检查在无网络的隔离副本中运行。\n核对后可回复这条消息「批准」。`;
    } else if (isExternalWriteApproval(approval.id)) {
      const raw = approval.decisionContext?.rawDetail;
      if (!raw || typeof preview.operationDigest !== 'string' || hasApprovalBidiControls(raw)) return desktop;
      text = `外部操作\n${raw}\n\n核对后可回复这条消息「批准」。`;
    } else {
      const { target, before, after } = preview;
      if (typeof target !== 'string' || typeof before !== 'string' || typeof after !== 'string') return desktop;
      text = `文件：${target}\n修改前：\n${before}\n修改后：\n${after || '删除上述片段'}\n\n核对后可回复这条消息「批准」。`;
    }
    if (text.length > 3000 || masker.mask(text) !== text) return desktop;
    return { text, review: { approvalId: approval.id, taskId: approval.taskId, runId: approval.runId, digest: lock.sha256 } };
  } catch {
    return desktop;
  }
}
