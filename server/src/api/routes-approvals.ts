import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { computeApprovalDigest, getApprovalLock, verifyApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { parseApprovalGrantPayload } from '../executor/run-manager-helpers.js';
import { resolveBudgetContinuation } from './resolve-budget-continuation.js';
import type { ServerDeps } from './server.js';

export async function handleApprovalRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>,
): Promise<boolean> {
  const method = req.method ?? 'GET';

  if (method === 'GET' && path === '/v1/approvals' && deps.ops) {
    const approvals = deps.ops.listPendingApprovals().map((a) => ({
      ...a,
      payloadDigest: getApprovalLock(deps.ops!, a.id)?.sha256 ?? computeApprovalDigest(a),
    }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ approvals }));
    return true;
  }

  const budgetResolve = /^\/v1\/approvals\/([^/]+)\/budget$/.exec(path);
  if (method === 'POST' && budgetResolve?.[1]) {
    const result = resolveBudgetContinuation(deps, budgetResolve[1], await readJson(req));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
    return true;
  }

  const apprResolve = /^\/v1\/approvals\/([^/]+)\/resolve$/.exec(path);
  if (method === 'POST' && apprResolve?.[1] && deps.ops) {
    const approvalId = apprResolve[1];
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
    if (approvalId.startsWith('budget:') && deps.ops.getPendingApprovalKind(approvalId) === 'budget_override') {
      throw new HttpError(409, 'budget_decision_required', '请使用待继续卡片选择如何处理预算。');
    }

    const pendingBefore = deps.ops.listPendingApprovals().find((a) => a.id === approvalId);
    let verifiedDigest: string | null = null;
    if (pendingBefore && decision === 'approved') {
      const lockCheck = verifyApprovalLock(deps.ops, pendingBefore, {
        expectedDigest: body.expectedPayloadDigest ?? body.expectedPayloadSha256 ?? null,
      });
      if (!lockCheck.ok) {
        throw new HttpError(409, 'approval_payload_drift', lockCheck.reason ?? 'Approval payload SHA-256 mismatch.');
      }
      verifiedDigest = lockCheck.actualDigest;
    }

    const hasLiveHandle = pendingBefore ? Boolean(deps.runManager?.hasActiveHandle(pendingBefore.taskId)) : false;
    let resolvedTask = null as ReturnType<typeof deps.tasks.getTask>;
    let resumedRunId: string | null = null;
    let grantedDirs: string[] = [];
    let prevSessionRef: string | null = null;
    let persistedResumeNote: string | null = null;

    const resolved = (deps.tx ? deps.tx.run.bind(deps.tx) : <T,>(fn: () => T) => fn())(() => {
      const appr = deps.ops!.resolveApproval(approvalId, decision, body.note ?? null);
      if (!appr) return null;
      deps.deskRepo?.resolveApprovalSnapshot(appr.runId, decision, body.note ?? null);
      const inboxEv = deps.alwaysOn?.enqueueInbox({
        sourceChannel: 'web',
        eventType: 'approval_reply',
        batchKey: `task:${appr.taskId}`,
        dedupeKey: `approval:${appr.id}:${body.decision}`,
        taskId: appr.taskId,
        payload: { kind: 'approval_reply', approvalId: appr.id, decision, note: body.note ?? null },
      });
      if (inboxEv) deps.alwaysOn?.ackInboxBatch([inboxEv.id]);

      // Atomically persist the queued resume_child Run in the same transaction when parked
      if (decision === 'approved' && !hasLiveHandle && deps.runManager) {
        const task = deps.tasks.getTask(appr.taskId);
        if (task) {
          resumedRunId = `run-${randomUUID().slice(0, 8)}`;
          const priorRuns = deps.tasks.listRunsByTask(task.id);
          const parentRun = priorRuns.find((r) => r.id === appr.runId) ?? null;
          prevSessionRef = priorRuns.find((r) => Boolean(r.executorSessionRef))?.executorSessionRef ?? null;
          grantedDirs = parseApprovalGrantPayload(appr.payloadPreview).grantedDirs;
          const turnId = parentRun?.turnId ?? parentRun?.id ?? appr.runId;
          const dirNote = grantedDirs.length > 0 ? `（已额外授权可写目录：${grantedDirs.join(', ')}）` : '';
          const lockNote = verifiedDigest ? ` [lock:${verifiedDigest.slice(0, 12)}]` : '';
          persistedResumeNote =
            appr.actionKind === 'human_intervention'
              ? `人工介入已回复${body.note ? `：${body.note}` : '（已处理阻塞条件，请继续执行）'}。请基于上轮阻塞上下文与 progress.md 断点继续完成任务。`
              : `审批已通过 (${appr.summary})${lockNote}${dirNote}${body.note ? `，备注：${body.note}` : ''}。请严格按已批准参数与 progress.md 断点继续完成任务，不得擅自更改参数。`;
          deps.ops!.setKv(`resume.payload.${resumedRunId}`, {
            resumeNote: persistedResumeNote,
            grantedDirs,
            resumeSessionRef: prevSessionRef,
            parentRunId: appr.runId,
            triggerInstruction: body.note?.trim() || appr.summary,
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
            parentRunId: appr.runId,
            triggerKind: 'resume_child',
            triggerInstruction: body.note?.trim() || appr.summary,
            pgid: null,
            leaseExpiresAt: null,
            branchName: null,
            worktreePath: null,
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
        }
      }
      return appr;
    });

    if (!resolved) throw new HttpError(404, 'not_found', 'Approval not found.');

    const deliveredLive = hasLiveHandle
      ? ((await deps.runManager?.resolveApproval(resolved.taskId, resolved.id, decision, body.note)) ?? false)
      : false;

    if (decision === 'approved') {
      if (resumedRunId && resolvedTask && deps.runManager) {
        deps.sse.broadcast({ type: 'task_updated', taskId: resolved.taskId, status: 'queued' });
        const resumeNote = persistedResumeNote ?? resolved.summary;
        void deps.runManager.startRun(resolvedTask, resumedRunId, resumeNote, undefined, 'human', {
          durableQueue: true,
          grantedDirs: grantedDirs.length > 0 ? grantedDirs : undefined,
          resumeSessionRef: prevSessionRef,
          parentRunId: resolved.runId,
          triggerKind: 'resume_child',
          triggerInstruction: body.note?.trim() || resolved.summary,
        });
      } else {
        deps.tasks.updateTaskStatus(resolved.taskId, 'running');
        deps.sse.broadcast({ type: 'task_updated', taskId: resolved.taskId, status: 'running' });
      }
    } else if (!deliveredLive) {
      deps.tasks.updateTaskStatus(resolved.taskId, 'cancelled');
      deps.sse.broadcast({ type: 'task_updated', taskId: resolved.taskId, status: 'cancelled' });
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ approval: resolved, resumedRunId }));
    return true;
  }

  return false;
}
