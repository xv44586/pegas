import { useRef, useState } from 'react';
import { ApiError, pegasApi } from '../../api/client.js';

export const UNVERIFIED_APPROVAL_NOTICE = '审批摘要无法验证。请拒绝这项旧审批，再重新发起事项。';

export function formatApprovalError(err: unknown): { message: string; isConflictOrHandled: boolean } {
  if (err instanceof ApiError) {
    const code = err.code ?? '';
    if (code === 'approval_lock_missing') return { message: UNVERIFIED_APPROVAL_NOTICE, isConflictOrHandled: true };
    if (code === 'approval_run_changed') {
      return { message: '事项已离开此审批轮次，正在同步最新状态…', isConflictOrHandled: true };
    }
    if (/approval_payload_drift/i.test(code) || /approval_payload_drift/i.test(err.message)) {
      return {
        message: '审批内容已发生变化（参数漂移），已刷新最新内容，请重新核对后再决定。',
        isConflictOrHandled: true,
      };
    }
    if (
      err.status === 404
      || (err.status === 409 && !/daily_budget_reached/i.test(code) && !/daily_budget_reached/i.test(err.message))
    ) {
      return {
        message: '该审批已在其他端处理完成，正在同步最新状态…',
        isConflictOrHandled: true,
      };
    }
    return { message: err.message || '审批提交失败，请重试。', isConflictOrHandled: false };
  }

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
  const inFlightRef = useRef<Set<string>>(new Set());

  const resolve = async (
    approvalId: string,
    decision: 'approved' | 'rejected',
    opts?: { note?: string; payloadDigest?: string; onSuccess?: () => void },
  ): Promise<boolean> => {
    if (inFlightRef.current.has(approvalId) || submittingId === approvalId) return false;
    inFlightRef.current.add(approvalId);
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
      inFlightRef.current.delete(approvalId);
      setSubmittingId(null);
    }
  };

  return { submittingId, notice, setNotice, resolve };
}
