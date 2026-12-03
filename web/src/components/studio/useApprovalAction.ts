import { useState } from 'react';
import { pegasApi } from '../../api/client.js';

export function formatApprovalError(err: unknown): { message: string; isConflictOrHandled: boolean } {
  const msg = err instanceof Error ? err.message : String(err);
  if (/approval_payload_drift/i.test(msg)) {
    return {
      message: '审批内容已发生变化（参数漂移），已刷新最新内容，请重新核对后再决定。',
      isConflictOrHandled: true,
    };
  }
  if (/404/.test(msg) || (/409/.test(msg) && !/daily_budget_reached/i.test(msg))) {
    return {
      message: '该审批已在其他端处理完成，正在同步最新状态…',
      isConflictOrHandled: true,
    };
  }
  return { message: msg || '审批提交失败，请重试。', isConflictOrHandled: false };
}

export function useApprovalAction(onRefresh: () => void) {
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const resolve = async (
    approvalId: string,
    decision: 'approved' | 'rejected',
    opts?: { note?: string; payloadDigest?: string; onSuccess?: () => void },
  ): Promise<boolean> => {
    if (submittingId === approvalId) return false;
    setSubmittingId(approvalId);
    setNotice(null);
    try {
      await pegasApi.resolveApproval(approvalId, decision, opts?.note, opts?.payloadDigest);
      opts?.onSuccess?.();
      onRefresh();
      return true;
    } catch (err) {
      const parsed = formatApprovalError(err);
      setNotice(parsed.message);
      if (parsed.isConflictOrHandled) onRefresh();
      return false;
    } finally {
      setSubmittingId(null);
    }
  };

  return { submittingId, notice, setNotice, resolve };
}
