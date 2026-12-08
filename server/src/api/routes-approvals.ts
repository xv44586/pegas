import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { listCurrentApprovalRequests, verifyApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { bindProjectCommandTicket, isProjectCommandApproval, pendingCheckRuleScope, skipAdditionalProjectChecks } from '../executor/project-command-approval.js';
import { parseApprovalGrantPayload } from '../executor/run-manager-helpers.js';
import { bindWorkspaceEditTicket, isWorkspaceEditApproval, workspaceApprovalTool } from '../executor/workspace-approval.js';
import { bindRunCommandTicket, isRunCommandApproval } from '../executor/command-approval.js';
import { dispatchQueuedResume, queueParkedResume } from '../scheduler/approval-resume.js';
import { resolveBudgetContinuation } from './resolve-budget-continuation.js';
import { routingSource } from './routes-v3-clarification.js';
import type { ServerDeps } from './server.js';
import { telegramAccount } from '../channels/telegram/account.js';
import { taskExternalTaintKey, type ExternalMcpTaint } from '../mcp/external-mcp-run.js';
import { bindExternalWriteTicket, isExternalWriteApproval, skipExternalWrite } from '../mcp/external-write-approval.js';
import { bindReminderTicket, canReviewReminder, isReminderApproval } from '../executor/reminder-approval.js';
import { configuredChecks } from '../executor/project-checks.js';
import { listProjectCheckRules, revokeProjectCheckRule, saveProjectCheckRule } from '../executor/project-check-rules.js';
import { runWorkspacePolicy } from '../domain/workspace-policy.js';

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

  if (method === 'GET' && path === '/v1/project-check-rules' && deps.ops) {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ rules: listProjectCheckRules(deps.ops) }));
    return true;
  }
  const ruleId = /^\/v1\/project-check-rules\/([a-f0-9-]{36})$/.exec(path)?.[1];
  if (method === 'DELETE' && ruleId && deps.ops) {
    revokeProjectCheckRule(deps.ops, ruleId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  if (method === 'GET' && path === '/v1/approvals' && deps.ops) {
    const { ops } = deps;
    const current = listCurrentApprovalRequests(deps.tasks, ops);
    const approvals = deps.config.piRpcBinary ? current.map((approval) => {
      const taintSource = ops.getKv<ExternalMcpTaint>(taskExternalTaintKey(approval.taskId));
      const task = isWorkspaceEditApproval(approval.id) ? deps.tasks.getTask(approval.taskId) : null;
      const operationTool = isRunCommandApproval(approval.id) ? 'run_command' : (task ? workspaceApprovalTool(ops, approval, task) ?? null : undefined);
      let ruleScope;
      if (isProjectCommandApproval(approval.id) && !taintSource && !approval.approvalLockMissing && !deps.emergencyStop?.paused) {
        const owner = deps.tasks.getTask(approval.taskId);
        if (owner?.projectId && deps.projects.getById(owner.projectId)?.archivedAt === null) {
          try { ruleScope = pendingCheckRuleScope(ops, approval, owner, deps.settings?.getStored().approvalPolicy ?? 'ask'); }
          catch { /* Keep the original approval visible when its operation cannot be verified. */ }
        }
      }
      return { ...approval, taintSource: taintSource ?? undefined, operationTool, ruleScope };
    }) : current;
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
    const { ops, tasks, config, runManager } = deps;
    const approvalId = decodeApprovalId(apprResolve[1]);
    const body = (await readJson(req)) as {
      decision?: 'approved' | 'rejected';
      note?: string;
      expectedPayloadSha256?: string;
      expectedPayloadDigest?: string;
      sourceChannel?: unknown;
      telegramApprovalAccount?: unknown;
      rememberCheckScope?: unknown;
    };
    const decision = body.decision;
    const source = config.piRpcBinary ? routingSource(req, deps, body.sourceChannel) : 'web';
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new HttpError(400, 'validation_error', 'decision must be approved or rejected.');
    }
    const workspaceEdit = isWorkspaceEditApproval(approvalId);
    const runCommand = isRunCommandApproval(approvalId);
    const projectCommand = isProjectCommandApproval(approvalId);
    const externalWrite = isExternalWriteApproval(approvalId);
    const reminder = isReminderApproval(approvalId);
    const parkedOperation = workspaceEdit || runCommand || projectCommand || externalWrite || reminder;
    const resolutionNote = typeof body.note === 'string' ? body.note : null;
    const note = resolutionNote?.trim() ?? '';
    const shouldResume = decision === 'approved' || (parkedOperation && Boolean(note));
    if (parkedOperation && shouldResume && (!deps.config.piRpcBinary || !deps.runManager)) {
      throw new HttpError(503, 'worker_unavailable', 'V3 审批续跑服务暂不可用。');
    }

    const remember = body.rememberCheckScope !== undefined;
    let registeredChecks: Awaited<ReturnType<typeof configuredChecks>>;
    if (remember) {
      if (!projectCommand || source !== 'web' || decision !== 'approved' || typeof body.rememberCheckScope !== 'string') {
        throw new HttpError(400, 'rule_not_supported', '此审批不能保存项目规则。');
      }
      const pending = ops.getApproval(approvalId);
      const projectId = pending && tasks.getTask(pending.taskId)?.projectId;
      if (projectId) registeredChecks = await configuredChecks(config.homeDir, projectId);
    }

    const runTx = deps.tx ? deps.tx.run.bind(deps.tx) : <T,>(fn: () => T) => fn();
    const resolved = runTx(() => {
      if (source === 'telegram' && body.telegramApprovalAccount !== undefined) {
        const telegram = deps.settings?.getTelegramStored();
        if (!telegram?.enabled || !telegram.notifyApproval
            || telegramAccount(telegram.botToken, Number(telegram.allowedUserId)) !== body.telegramApprovalAccount) {
          throw new HttpError(403, 'telegram_approval_account_changed', 'Telegram 审批帐户已变更，请打开当前审批。');
        }
        if (decision === 'approved' && deps.emergencyStop?.paused) {
          throw new HttpError(409, 'execution_paused', '执行队列已暂停，请在桌面恢复后再批准。');
        }
      }
      if (approvalId.startsWith('budget:') && ops.getPendingApprovalKind(approvalId) === 'budget_override') {
        throw new HttpError(409, 'budget_decision_required', '请使用待继续卡片选择如何处理预算。');
      }

      const pendingBefore = ops.getApproval(approvalId);
      if (!pendingBefore) return null;
      if (pendingBefore.status !== 'pending') {
        if (parkedOperation || (config.piRpcBinary && pendingBefore.status === 'expired')) {
          throw new HttpError(409, 'approval_already_resolved', '这项审批已经处理。请查看事项当前状态。');
        }
        return null;
      }
      const task = tasks.getTask(pendingBefore.taskId);
      const parentRun = tasks.getCurrentParkedRun(task, pendingBefore.runId, 'waiting_approval');
      if (!task || !parentRun) {
        throw new HttpError(409, 'approval_run_changed', '任务已离开此审批轮次，请刷新后查看。');
      }
      if (reminder && source === 'telegram' && !canReviewReminder(ops, pendingBefore, body.telegramApprovalAccount)) {
        throw new HttpError(403, 'reminder_telegram_account_changed', '提醒审批与此 Telegram 私聊不匹配，请从桌面查看。');
      }

      let verifiedDigest: string | null = null;
      if (decision === 'approved') {
        const expectedDigest = body.expectedPayloadDigest ?? body.expectedPayloadSha256;
        if (parkedOperation && (typeof expectedDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedDigest))) {
          throw new HttpError(409, 'approval_digest_required', '请打开审批卡核对本次操作后再批准。');
        }
        const lockCheck = verifyApprovalLock(ops, pendingBefore, {
          expectedDigest: typeof expectedDigest === 'string' ? expectedDigest : null,
        });
        if (lockCheck.reason === 'missing_approval_lock') {
          throw new HttpError(409, 'approval_lock_missing', '这项审批缺少可验证的原始摘要，请拒绝并重新发起事项。');
        }
        if (!lockCheck.ok) {
          throw new HttpError(409, 'approval_payload_drift', lockCheck.reason ?? 'Approval payload SHA-256 mismatch.');
        }
        verifiedDigest = lockCheck.actualDigest;
      }

      if (remember) {
        const scope = pendingCheckRuleScope(ops, pendingBefore, task, deps.settings?.getStored().approvalPolicy ?? 'ask',
          { project: deps.projects.getById(task.projectId ?? ''), homeDir: config.homeDir, worktreesDir: config.worktreesDir });
        if (!scope || scope.digest !== body.rememberCheckScope || deps.emergencyStop?.paused
          || JSON.stringify(registeredChecks) !== JSON.stringify(scope.checks)) {
          throw new HttpError(409, 'check_rule_changed', '可保存的检查范围或当前权限已变化，请刷新后核对。');
        }
        saveProjectCheckRule(ops, scope);
      }

      let resumed: ReturnType<typeof queueParkedResume> | null = null;
      if (shouldResume && runManager) {
        const grantedDirs = parkedOperation ? [] : parseApprovalGrantPayload(pendingBefore.payloadPreview).grantedDirs;
        const dirNote = grantedDirs.length > 0 ? `（已额外授权可写目录：${grantedDirs.join(', ')}）` : '';
        const lockNote = verifiedDigest ? ` [lock:${verifiedDigest.slice(0, 12)}]` : '';
        let resumeNote = workspaceEdit
          ? decision === 'approved' ? '文件修改已获批准，由 Pegas 按绑定的操作执行。' : `前一轮的文件修改被拒绝。用户理由：${note}\n按该理由继续事项，原修改仍需审批。`
          : pendingBefore.actionKind === 'human_intervention'
            ? `人工介入已回复${resolutionNote ? `：${resolutionNote}` : '（已处理阻塞条件，请继续执行）'}。请基于上轮阻塞上下文与 progress.md 断点继续完成任务。`
            : `审批已通过 (${pendingBefore.summary})${lockNote}${dirNote}${resolutionNote ? `，备注：${resolutionNote}` : ''}。请严格按已批准参数与 progress.md 断点继续完成任务，不得擅自更改参数。`;
        if (runCommand) resumeNote = decision === 'approved' ? 'Pegas 将在原授权工作目录执行已批准的命令，并把输出回传给当前事项。'
          : `用户拒绝执行该命令。理由：${note}\n请按理由继续原事项，不要重复申请同一被拒命令。`;
        if (projectCommand) resumeNote = decision === 'approved' ? '继续执行已批准的项目检查。'
          : `用户拒绝了额外项目检查。理由：${note}\n请按理由继续原事项。`;
        if (externalWrite) resumeNote = decision === 'approved' ? 'Pegas 将按绑定的请求执行外部操作，收到回执后继续本事项。'
          : `用户拒绝了外部操作。理由：${note}\n请按理由继续原事项。`;
        if (reminder) {
          const title = pendingBefore.summary === '后台跟进待批准' ? '后台跟进' : '提醒';
          resumeNote = decision === 'approved' ? `Pegas 将按批准的参数保存${title}，收到回执后向用户确认。`
            : `用户拒绝了原${title}。理由：${note}\n请按理由继续，原安排未保存。`;
        }
        const policy = deps.config.piRpcBinary ? deps.settings?.getStored().approvalPolicy ?? 'ask' : undefined;
        resumed = queueParkedResume({ tasks, ops, policy }, task, parentRun, {
          kind: 'approval', resumeNote, grantedDirs, triggerInstruction: note || pendingBefore.summary,
        });
        if (workspaceEdit && decision === 'approved') bindWorkspaceEditTicket(ops, task, pendingBefore, resumed.run.id);
        if (runCommand && decision === 'approved') bindRunCommandTicket(ops, task, pendingBefore, resumed.run.id);
        if (reminder && decision === 'approved') {
          if (deps.emergencyStop?.paused || policy === 'read_only' || runWorkspacePolicy(ops, parentRun.id) === 'read_only') {
            throw new HttpError(409, 'reminder_write_unavailable', '当前权限或全局暂停状态不允许保存提醒。');
          }
          const telegram = deps.settings?.getTelegramStored();
          const owner = Number(telegram?.allowedUserId);
          const account = telegram?.enabled && telegram.botToken && Number.isSafeInteger(owner) && owner > 0
            ? telegramAccount(telegram.botToken, owner) : null;
          bindReminderTicket(ops, pendingBefore, task, resumed.run.id, account);
        }
        if (externalWrite) {
          if (decision === 'approved') bindExternalWriteTicket(ops, pendingBefore, task, resumed.run.id);
          else skipExternalWrite(ops, pendingBefore, task, parentRun.turnId ?? parentRun.id);
        }
        if (projectCommand) {
          if (decision === 'approved') bindProjectCommandTicket(ops, pendingBefore, task, resumed.run.id);
          else skipAdditionalProjectChecks(ops, parentRun.turnId ?? parentRun.id);
        }
      }

      const appr = ops.resolveApproval(approvalId, decision, resolutionNote, resumed?.run.id ?? null);
      if (!appr) {
        throw new HttpError(404, 'not_found', 'Approval not found.');
      }

      const inboxEv = deps.alwaysOn?.enqueueInbox({
        sourceChannel: source,
        eventType: 'approval_reply',
        batchKey: `task:${appr.taskId}`,
        dedupeKey: `approval:${appr.id}:${decision}`,
        taskId: appr.taskId,
        payload: { kind: 'approval_reply', approvalId: appr.id, decision, note: resolutionNote },
      });
      if (inboxEv) deps.alwaysOn?.ackInboxBatch([inboxEv.id]);

      const status = resumed ? 'queued' : decision === 'approved' ? 'running' : 'cancelled';
      if (!resumed) {
        if (status === 'cancelled') tasks.finishRun(parentRun.id, 'cancelled', null, resolutionNote ?? 'Rejected by user.');
        tasks.updateTaskStatus(appr.taskId, status);
      }

      let rejectionEventId: string | null = null;
      if (decision === 'rejected' && note) {
        rejectionEventId = `ev-${randomUUID()}`;
        tasks.insertTimelineEvent({
          id: rejectionEventId,
          taskId: task.id,
          runId: resumed?.run.id ?? parentRun.id,
          turnId: parentRun.turnId ?? parentRun.id,
          sourceChannel: source,
          externalMessageId: null,
          kind: 'user_message',
          content: note,
          steerConsumedByRunId: null,
          createdAt: new Date().toISOString(),
          metadata: {
            approvalRejectionId: appr.id,
            approvalRejectionForRunId: parentRun.id,
            ...(resumed ? { approvalRejectionRunId: resumed.run.id } : {}),
          },
        });
      }

      return { approval: appr, resumed, status, rejectionEventId };
    });

    if (!resolved) throw new HttpError(404, 'not_found', 'Approval not found.');

    deps.sse.broadcast({ type: 'task_updated', taskId: resolved.approval.taskId, status: resolved.status });
    if (resolved.rejectionEventId) {
      deps.sse.broadcast({ type: 'timeline_updated', taskId: resolved.approval.taskId, eventId: resolved.rejectionEventId });
    }
    if (resolved.resumed && runManager) {
      void dispatchQueuedResume({ config, tasks, ops, runManager, sse: deps.sse }, resolved.resumed.run)
        .catch((error: unknown) => console.error('[pegas] Approval resume dispatch failed.', error));
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ approval: resolved.approval, resumedRunId: resolved.resumed?.run.id ?? null }));
    return true;
  }

  return false;
}
