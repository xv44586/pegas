import { getApprovalLock, verifyApprovalLock } from '../../domain/approval-lock.js';
import { PrivacyMasker } from '../../domain/privacy-masker.js';
import { isWorkspaceEditApproval } from '../../executor/workspace-approval.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';

const masker = new PrivacyMasker();
export const telegramApprovalReviewKey = (externalMessageId: string) => `telegram.approval.review.${externalMessageId}`;
export interface TelegramApprovalReview { approvalId: string; taskId: string; runId: string; digest: string }

export function formatTelegramApproval(ops: OpsRepository, approvalId: string | null): { text: string; review?: TelegramApprovalReview } {
  const approval = approvalId && isWorkspaceEditApproval(approvalId) ? ops.getApproval(approvalId) : null;
  const lock = approval && getApprovalLock(ops, approval.id);
  const desktop = { text: '请在桌面核对完整修改后批准。' };
  if (!approval || !lock) return desktop;
  if (approval.status !== 'pending') return { text: '这项审批已经处理。请查看事项当前状态。' };
  if (!verifyApprovalLock(ops, approval).ok) return desktop;
  try {
    const { target, before, after } = JSON.parse(approval.payloadPreview) as Record<string, unknown>;
    if (typeof target !== 'string' || typeof before !== 'string' || typeof after !== 'string') return desktop;
    const text = `文件：${target}\n修改前：\n${before}\n修改后：\n${after || '删除上述片段'}\n\n核对后可回复这条消息「批准」。`;
    if (text.length > 3000 || masker.mask(text) !== text) return desktop;
    return { text, review: { approvalId: approval.id, taskId: approval.taskId, runId: approval.runId, digest: lock.sha256 } };
  } catch {
    return desktop;
  }
}
