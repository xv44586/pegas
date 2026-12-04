import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { computeApprovalDigest, getApprovalLock, verifyApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { parseApprovalGrantPayload } from '../executor/run-manager-helpers.js';
import { resolveBudgetContinuation } from './resolve-budget-continuation.js';
import type { ServerDeps } from './server.js';

function decodeApprovalId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'validation_error', 'Invalid URL-encoded approvalId.');
  }
}

export async function handleApprovalRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>,
): Promise<boolean> {
  const method = req.method ?? 'GET';

  if (method === 'GET' && path === '/v1/approvals' && deps.ops) {
    const approvals = deps.ops.listPendingApprovals()
      .filter((a) => deps.tasks.getCurrentParkedRun(
        deps.tasks.getTask(a.taskId), a.runId, a.actionKind === 'budget_override' ? 'waiting_continue' : 'waiting_approval',
      ))
      .map((a) => ({
        ...a,
        payloadDigest: getApprovalLock(deps.ops!, a.id)?.sha256 ?? computeApprovalDigest(a),
      }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ approvals }));
    return true;
  }

  const budgetResolve = /^\/v1\/approvals\/([^/]+)\/budget$/.exec(path);
  if (method === 'POST' && budgetResolve?.[1]) {
    const approvalId = decodeApprovalId(budgetResolve[1]);
    const result = resolveBudgetContinuation(deps, approvalId, await readJson(req));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
    return true;
  }

  const apprResolve = /^\/v1\/approvals\/([^/]+)\/resolve$/.exec(path);
  if (method === 'POST' && apprResolve?.[1] && deps.ops) {
    const approvalId = decodeApprovalId(apprResolve[1]);
    const body = (await readJson(req)) as {
      decision?: 'approved' | 'rejected';
      note?: string;
      expectedPayloadSha256?: string;
      expectedPayloadDigest?: string;
    };
    const decision = body.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new HttpError(400, 'validation_error', 'decision must be approved or rejected.');
    }

    let resolvedTask = null as ReturnType<typeof deps.tasks.getTask>;
    let resumedRunId: string | null = null;
    let grantedDirs: string[] = [];
    let prevSessionRef: string | null = null;
    let prevBranchName: string | null = null;
    let prevWorktreePath: string | null = null;
    let persistedResumeNote: string | null = null;
    let broadcastStatus: 'queued' | 'running' | 'cancelled' | null = null;

    const runTx = deps.tx ? deps.tx.run.bind(deps.tx) : <T,>(fn: () => T) => fn();
    const resolved = runTx(() => {
      if (approvalId.startsWith('budget:') && deps.ops!.getPendingApprovalKind(approvalId) === 'budget_override') {
        throw new HttpError(409, 'budget_decision_required', '请使用待继续卡片选择如何处理预算。');
      }

      const pendingBefore = deps.ops!.listPendingApprovals().find((a) => a.id === approvalId);
      if (!pendingBefore) return null;
      const task = deps.tasks.getTask(pendingBefore.taskId);
      const parentRun = deps.tasks.getCurrentParkedRun(task, pendingBefore.runId, 'waiting_approval');
      if (!task || !parentRun) {
        throw new HttpError(409, 'approval_run_changed', '任务已离开此审批轮次，请刷新后查看。');
      }

      let verifiedDigest: string | null = null;
      if (decision === 'approved') {
        const lockCheck = verifyApprovalLock(deps.ops!, pendingBefore, {
          expectedDigest: body.expectedPayloadDigest ?? body.expectedPayloadSha256 ?? null,
        });
        if (!lockCheck.ok) {
          throw new HttpError(409, 'approval_payload_drift', lockCheck.reason ?? 'Approval payload SHA-256 mismatch.');
        }
        verifiedDigest = lockCheck.actualDigest;
      }

      // Atomically persist the queued resume_child Run before resolving approval so consumed_by_run_id links cleanly
      if (decision === 'approved' && deps.runManager) {
        resumedRunId = `run-${randomUUID().slice(0, 8)}`;
        prevBranchName = parentRun.branchName;
        prevWorktreePath = parentRun.worktreePath;
        prevSessionRef = parentRun.executorSessionRef;
        grantedDirs = parseApprovalGrantPayload(pendingBefore.payloadPreview).grantedDirs;
        const turnId = parentRun.turnId ?? parentRun.id;
        const dirNote = grantedDirs.length > 0 ? `（已额外授权可写目录：${grantedDirs.join(', ')}）` : '';
        const lockNote = verifiedDigest ? ` [lock:${verifiedDigest.slice(0, 12)}]` : '';
        persistedResumeNote =
          pendingBefore.actionKind === 'human_intervention'
            ? `人工介入已回复${body.note ? `：${body.note}` : '（已处理阻塞条件，请继续执行）'}。请基于上轮阻塞上下文与 progress.md 断点继续完成任务。`
            : `审批已通过 (${pendingBefore.summary})${lockNote}${dirNote}${body.note ? `，备注：${body.note}` : ''}。请严格按已批准参数与 progress.md 断点继续完成任务，不得擅自更改参数。`;
        deps.ops!.setKv(`resume.payload.${resumedRunId}`, {
          kind: 'approval',
          resumeNote: persistedResumeNote,
          resumeFromRunId: pendingBefore.runId,
          grantedDirs,
          resumeSessionRef: prevSessionRef,
          parentRunId: pendingBefore.runId,
          triggerInstruction: body.note?.trim() || pendingBefore.summary,
        });
        deps.tasks.incrementReopened(task.id, resumedRunId);
        deps.tasks.updateTaskStatus(task.id, 'queued', resumedRunId);
        deps.tasks.insertRun({
          id: resumedRunId,
          taskId: task.id,
          turnId,
          executorId: task.executorId,
          executionMode: task.executionMode,
          status: 'queued',
          parentRunId: pendingBefore.runId,
          triggerKind: 'resume_child',
          triggerInstruction: body.note?.trim() || pendingBefore.summary,
          pgid: null,
          leaseExpiresAt: null,
          branchName: prevBranchName,
          worktreePath: prevWorktreePath,
          worktreeCleanedAt: null,
          executorSessionRef: prevSessionRef,
          contextSnapshotPath: null,
          summary: null,
          errorMessage: null,
          startedAt: null,
          finishedAt: null,
          createdAt: new Date().toISOString(),
        });
        resolvedTask = deps.tasks.getTask(task.id);
        broadcastStatus = 'queued';
      }

      const appr = deps.ops!.resolveApproval(approvalId, decision, body.note ?? null, resumedRunId);
      if (!appr) {
        throw new HttpError(404, 'not_found', 'Approval not found.');
      }

      deps.deskRepo?.resolveApprovalSnapshot(appr.runId, decision, body.note ?? null);
      const inboxEv = deps.alwaysOn?.enqueueInbox({
        sourceChannel: 'web',
        eventType: 'approval_reply',
        batchKey: `task:${appr.taskId}`,
        dedupeKey: `approval:${appr.id}:${decision}`,
        taskId: appr.taskId,
        payload: { kind: 'approval_reply', approvalId: appr.id, decision, note: body.note ?? null },
      });
      if (inboxEv) deps.alwaysOn?.ackInboxBatch([inboxEv.id]);

      if (decision === 'approved' && !broadcastStatus) {
        deps.tasks.updateTaskStatus(appr.taskId, 'running');
        broadcastStatus = 'running';
      } else if (decision === 'rejected') {
        deps.tasks.finishRun(parentRun.id, 'cancelled', null, body.note ?? 'Rejected by user.');
        deps.tasks.updateTaskStatus(appr.taskId, 'cancelled');
        broadcastStatus = 'cancelled';
      }

      return appr;
    });

    if (!resolved) throw new HttpError(404, 'not_found', 'Approval not found.');

    if (decision === 'approved' && resumedRunId && resolvedTask && deps.runManager) {
      deps.sse.broadcast({ type: 'task_updated', taskId: resolved.taskId, status: 'queued' });
      const resumeNote = persistedResumeNote ?? resolved.summary;
      void deps.runManager.startRun(resolvedTask, resumedRunId, resumeNote, undefined, 'human', {
        durableQueue: true,
        resumeFromRunId: resolved.runId,
        grantedDirs: grantedDirs.length > 0 ? grantedDirs : undefined,
        resumeSessionRef: prevSessionRef,
        parentRunId: resolved.runId,
        triggerKind: 'resume_child',
        triggerInstruction: body.note?.trim() || resolved.summary,
      });
    } else if (broadcastStatus) {
      deps.sse.broadcast({ type: 'task_updated', taskId: resolved.taskId, status: broadcastStatus });
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ approval: resolved, resumedRunId }));
    return true;
  }

  return false;
}
