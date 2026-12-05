import { createHash } from 'node:crypto';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { DeskRepository } from '../storage/repositories/desk-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { ApprovalRecord, OpsRepository } from '../storage/repositories/ops-repo.js';

export interface ApprovalPayloadLockInput {
  actionKind: string;
  summary: string;
  payloadPreview: string;
}

export interface StoredApprovalLock {
  sha256: string;
  actionKind: string;
  summary: string;
  createdAt: string;
}

export const hasApprovalBidiControls = (value: string) => /\p{Bidi_Control}/u.test(value);

function canonicalizeValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      out[key] = canonicalizeValue((val as Record<string, unknown>)[key]);
    }
    return out;
  }
  return val;
}

function normalizePayloadPreview(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(canonicalizeValue(JSON.parse(trimmed)));
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function computeApprovalDigest(input: ApprovalPayloadLockInput): string {
  const canonical = JSON.stringify({
    actionKind: input.actionKind.trim(),
    summary: input.summary.trim(),
    payloadPreview: normalizePayloadPreview(input.payloadPreview),
  });
  return createHash('sha256').update(canonical, 'utf-8').digest('hex');
}

export function approvalLockKvKey(approvalId: string): string {
  return `approval.lock.${approvalId}`;
}

export function recordApprovalLock(
  ops: Pick<OpsRepository, 'setKv'>,
  approvalId: string,
  input: ApprovalPayloadLockInput,
): StoredApprovalLock {
  const lock: StoredApprovalLock = {
    sha256: computeApprovalDigest(input),
    actionKind: input.actionKind,
    summary: input.summary,
    createdAt: new Date().toISOString(),
  };
  ops.setKv(approvalLockKvKey(approvalId), lock);
  return lock;
}

export function getApprovalLock(
  ops: Pick<OpsRepository, 'getKv'>,
  approvalId: string,
): StoredApprovalLock | null {
  try {
    const lock = ops.getKv<StoredApprovalLock>(approvalLockKvKey(approvalId));
    return typeof lock?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(lock.sha256) ? lock : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function verifyApprovalLock(
  ops: Pick<OpsRepository, 'getKv'>,
  approval: Pick<ApprovalRecord, 'id' | 'actionKind' | 'summary' | 'payloadPreview'>,
  options?: {
    expectedDigest?: string | null;
    candidate?: Partial<ApprovalPayloadLockInput>;
  },
): { ok: boolean; expectedDigest: string | null; actualDigest: string; reason?: string } {
  const actualDigest = computeApprovalDigest({
    actionKind: options?.candidate?.actionKind ?? approval.actionKind,
    summary: options?.candidate?.summary ?? approval.summary,
    payloadPreview: options?.candidate?.payloadPreview ?? approval.payloadPreview,
  });

  const stored = getApprovalLock(ops, approval.id);
  const lockedDigest = stored?.sha256 ?? null;

  if (lockedDigest === null) {
    return {
      ok: false,
      expectedDigest: null,
      actualDigest,
      reason: 'missing_approval_lock',
    };
  }

  if (lockedDigest && lockedDigest !== actualDigest) {
    return {
      ok: false,
      expectedDigest: lockedDigest,
      actualDigest,
      reason: `Approval payload drifted from locked SHA-256 (${lockedDigest.slice(0, 12)} !== ${actualDigest.slice(0, 12)}).`,
    };
  }

  const callerDigest = options?.expectedDigest?.trim() || null;
  if (callerDigest && callerDigest !== actualDigest) {
    return {
      ok: false,
      expectedDigest: callerDigest,
      actualDigest,
      reason: `Approval payload does not match caller expected SHA-256 (${callerDigest.slice(0, 12)} !== ${actualDigest.slice(0, 12)}).`,
    };
  }

  return { ok: true, expectedDigest: lockedDigest ?? actualDigest, actualDigest };
}

export function describeApprovalLock(
  ops: Pick<OpsRepository, 'getKv'>,
  approval: Pick<ApprovalRecord, 'id' | 'actionKind'>,
): { payloadDigest?: string; approvalLockMissing?: true } {
  if (approval.actionKind === 'budget_override') return {};
  const lock = getApprovalLock(ops, approval.id);
  return lock ? { payloadDigest: lock.sha256 } : { approvalLockMissing: true };
}

export function listCurrentPendingApprovals(tasks: TaskRepository, ops: OpsRepository) {
  return ops.listPendingApprovals().filter((approval) => tasks.getCurrentParkedRun(
    tasks.getTask(approval.taskId), approval.runId,
    approval.actionKind === 'budget_override' ? 'waiting_continue' : 'waiting_approval',
  ));
}

export function listCurrentApprovalRequests(tasks: TaskRepository, ops: OpsRepository) {
  return listCurrentPendingApprovals(tasks, ops)
    .map((approval) => ({ ...approval, ...describeApprovalLock(ops, approval) }));
}

export function recoverUnverifiedApprovals(
  tasks: TaskRepository, ops: OpsRepository, deskRepo: DeskRepository, outbox: AlwaysOnRepository,
): void {
  const note = '旧审批缺少可验证的原始摘要，已失效。请重新发起事项，确认新审批后继续。';
  ops.inTransaction(() => {
    for (const approval of listCurrentApprovalRequests(tasks, ops)) {
      if (!approval.approvalLockMissing) continue;
      if (!ops.expireApproval(approval.id, note)) continue;
      tasks.finishRun(approval.runId, 'failed', null, note);
      tasks.updateTaskStatusIfActiveRun(approval.taskId, 'failed', approval.runId);
      deskRepo.interruptUnverifiedApproval(approval.runId, note);
      outbox.suppressRunDecisionNotifications(approval.runId);
    }
  });
}
