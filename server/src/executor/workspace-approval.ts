import { createHash, randomUUID } from 'node:crypto';
import type { Task } from '@pegas/contracts';
import { applyApprovedWorkspaceEdit, type WorkspaceToolScope, type WorkspaceWriteOp } from '../bridge/workspace-tools.js';
import { verifyApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import { hasContinuationInput, resumePayloadKey, runInputKey, type ResumePayload, type RunInput } from '../scheduler/approval-resume.js';
import type { TransactionManager } from '../storage/db.js';
import type { ApprovalRecord, OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { projectCommandTicketKey, type ProjectCommandTicket } from './project-command-approval.js';
import { processGroupExists } from './process-group.js';
import { externalWriteReviewMessage, externalWriteTicketKey, type ExternalWriteTicket } from '../mcp/external-write-approval.js';
import { recordWorkerApproval } from './run-approval.js';
import type { SkillWrite } from '../domain/skill-store.js';
import { reminderTicketKey, type ReminderTicket } from './reminder-approval.js';
import { runCommandTicketKey, type RunCommandTicket } from './command-approval.js';

const prefix = 'workspace-edit:';
const masker = new PrivacyMasker();
const requestKey = (id: string) => `approval.workspace_edit.${id}`;
export const workspaceEditTicketKey = (runId: string) => `approval.workspace_ticket.${runId}`;
export const isWorkspaceEditApproval = (id: string) => id.startsWith(prefix);

interface EditRequest {
  taskId: string;
  projectId: string | null;
  parentRunId: string;
  operation: WorkspaceWriteOp | SkillWrite;
}

export interface WorkspaceEditTicket {
  approvalId: string;
  state: 'ready' | 'claimed' | 'applied' | 'not_executed' | 'unknown';
  result?: { version: string; changed: boolean; snapshotPath?: string };
}

function operationToolName(operation: WorkspaceWriteOp | SkillWrite): 'edit_file' | 'create_file' | 'delete_file' | 'propose_skill' {
  if ('kind' in operation) return 'propose_skill';
  return operation.tool ?? 'edit_file';
}

function describeEdit(operation: WorkspaceWriteOp | SkillWrite): string {
  const tool = operationToolName(operation);
  const fields = 'kind' in operation
    ? { path: operation.target, before: operation.previous?.text ?? '', after: operation.replacement }
    : operation.tool === 'create_file'
      ? { path: operation.args.path, before: '', after: operation.args.content }
      : operation.tool === 'delete_file'
        ? { path: operation.args.path, before: operation.previewText, after: '' }
        : { path: operation.args.path, before: operation.args.oldText, after: operation.args.newText };
  return JSON.stringify({
    tool: tool === 'propose_skill' ? 'edit_file' : tool,
    target: masker.mask(operation.target), file: masker.mask(fields.path), before: fields.before, after: fields.after,
    operationDigest: createHash('sha256').update(JSON.stringify(operation)).digest('hex'),
  });
}

export function parkWorkspaceEdit(
  deps: Parameters<typeof recordWorkerApproval>[0], task: Task, runId: string, operation: WorkspaceWriteOp | SkillWrite, stop: () => void, reason?: string,
): void {
  if (!('kind' in operation)) {
    const tooLarge = operation.tool === 'create_file' ? operation.args.content.length > 4000
      : operation.tool === 'delete_file' ? false
        : operation.args.oldText.length > 4000 || operation.args.newText.length > 4000;
    if (tooLarge) throw new HttpError(413, 'approval_edit_too_large', '请缩小修改范围，让审批卡可以展示完整内容。');
  }
  const approvalId = prefix + randomUUID();
  const request: EditRequest = { taskId: task.id, projectId: task.projectId, parentRunId: runId, operation };
  const completed = deps.tasks.listAuditByTask(task.id, 20)
    .filter((entry) => entry.runId === runId && entry.entryType === 'tool_call').reverse().map((entry) => entry.summary);
  const verb = 'kind' in operation ? '保存 Skill' : operation.tool === 'create_file' ? '新建文件' : operation.tool === 'delete_file' ? '删除文件' : '修改文件';
  recordWorkerApproval(deps, task, runId, {
    type: 'approval_needed', approvalId, actionKind: 'system_change',
    summary: `${verb}「${masker.mask(operation.target)}」需要批准。${reason ?? ''}`,
    payloadPreview: describeEdit(operation),
  }, completed, { persist: () => deps.ops.setKv(requestKey(approvalId), request), afterCommit: stop });
}

function loadOperation(ops: OpsRepository, approval: ApprovalRecord, task: Task): EditRequest {
  const request = ops.getKv<EditRequest>(requestKey(approval.id));
  if (request?.taskId !== task.id || request.projectId !== task.projectId || request.parentRunId !== approval.runId
    || !verifyApprovalLock(ops, approval, { candidate: { payloadPreview: describeEdit(request.operation) } }).ok) {
    throw new HttpError(409, 'approval_operation_changed', '原审批操作或项目已变化。请确认当前事项后重新申请。');
  }
  return request;
}

export function workspaceApprovalTool(ops: OpsRepository, approval: ApprovalRecord, task: Task): 'edit_file' | 'create_file' | 'delete_file' | 'propose_skill' | undefined {
  try {
    return operationToolName(loadOperation(ops, approval, task).operation);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return undefined;
  }
}

function requirePersonalSkillScope(task: Task, operation: EditRequest['operation']): void {
  if ('kind' in operation && task.projectId !== null) {
    throw new HttpError(403, 'skill_personal_scope_required', '全局 Skill 只能从个人事项提议和保存。');
  }
}

export function bindWorkspaceEditTicket(ops: OpsRepository, task: Task, approval: ApprovalRecord, runId: string): void {
  const { operation } = loadOperation(ops, approval, task);
  requirePersonalSkillScope(task, operation);
  ops.setKv(workspaceEditTicketKey(runId), { approvalId: approval.id, state: 'ready' } satisfies WorkspaceEditTicket);
}

export function applyWorkspaceEditTicket(
  ops: OpsRepository, tasks: TaskRepository, task: Task, runId: string, workspace: WorkspaceToolScope | undefined,
  authorizeLegacyTicketRoot?: WorkspaceToolScope['authorizeExternal'],
  applySkill?: (operation: SkillWrite) => NonNullable<WorkspaceEditTicket['result']>,
): string | undefined {
  const key = workspaceEditTicketKey(runId);
  const claim = ops.inTransaction(() => {
    const ticket = ops.getKv<WorkspaceEditTicket>(key);
    if (!ticket) return;
    if (ticket.state !== 'ready' && ticket.state !== 'applied') {
      throw new HttpError(409, 'approval_operation_unavailable', '已批准操作无法自动重试。请查看该次审批的执行结果。');
    }
    const approval = ops.getApproval(ticket.approvalId);
    const current = tasks.getTask(task.id);
    const run = tasks.getRun(runId);
    if (approval?.status !== 'approved' || approval.taskId !== task.id || approval.consumedByRunId !== runId
      || current?.activeRunId !== runId || current.status !== 'running' || run?.status !== 'running'
      || run.taskId !== task.id || run.parentRunId !== approval.runId) {
      throw new HttpError(409, 'approval_ticket_invalid', '审批票据与当前续跑轮次不匹配。');
    }
    const { operation } = loadOperation(ops, approval, current);
    requirePersonalSkillScope(current, operation);
    if ('kind' in operation ? !applySkill : !workspace) {
      throw new HttpError(409, 'approval_ticket_invalid', '续跑轮次缺少该操作的执行权限。');
    }
    if (ticket.state === 'ready') ops.setKv(key, { ...ticket, state: 'claimed' });
    return { ticket, operation, workspace };
  });
  if (!claim) return;
  const { ticket, operation } = claim;
  if (ticket.state === 'ready') {
    let result: WorkspaceEditTicket['result'];
    try {
      // Pre-snapshot Runs may finish the exact bound write without granting the Worker a secondary root.
      if ('kind' in operation) result = applySkill!(operation);
      else {
        const scope = authorizeLegacyTicketRoot ? { ...claim.workspace!, authorizeExternal: authorizeLegacyTicketRoot } : claim.workspace!;
        result = applyApprovedWorkspaceEdit(scope, operation);
      }
    } catch (error) {
      ops.setKv(key, { ...ticket, state: error instanceof HttpError ? 'not_executed' : 'unknown' });
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, 'approval_edit_unknown', '审批操作结果待核对。Pegas 已暂停该事项的自动执行。');
    }
    ops.inTransaction(() => {
      ops.setKv(key, { ...ticket, state: 'applied', result });
      ops.appendAudit({ taskId: task.id, runId, entryType: 'workspace_edit_applied',
        summary: `已执行获批文件修改「${masker.mask(operation.target)}」`, detail: { approvalId: ticket.approvalId, ...result } });
    });
  }
  return `Pegas 已执行经批准的文件操作「${masker.mask(operation.target)}」。请根据执行结果继续事项。`;
}

export function recoverWorkspaceEditRuns(
  tx: TransactionManager, ops: OpsRepository, tasks: TaskRepository, interruptedRuns: ReadonlySet<string> = new Set(),
): void {
  for (const run of tasks.listZombieRuns()) {
    if (run.status !== 'running' || run.triggerKind !== 'resume_child' || !run.taskId) continue;
    const task = tasks.getTask(run.taskId);
    if (task?.activeRunId !== run.id || task.status !== 'running') continue;
    const projectTicket = ops.getKv<ProjectCommandTicket>(projectCommandTicketKey(run.id));
    const writeTicket = ops.getKv<ExternalWriteTicket>(externalWriteTicketKey(run.id));
    if (writeTicket && (writeTicket.state === 'claimed' || writeTicket.state === 'unknown')) {
      ops.inTransaction(() => {
        ops.setKv(externalWriteTicketKey(run.id), { ...writeTicket, state: 'unknown' });
        if (!interruptedRuns.has(run.id)) tasks.markRunFailed(run.id, externalWriteReviewMessage);
      });
      continue;
    }
    if (writeTicket?.state === 'applied' && writeTicket.continuationStarted) {
      if (!interruptedRuns.has(run.id)) tasks.markRunFailed(run.id, '外部操作已完成，后续对话在重启前已开始。请查看本轮操作回执后继续。');
      continue;
    }
    if ((projectTicket || writeTicket) && interruptedRuns.has(run.id)) continue;
    if (run.pgid && (!writeTicket || process.platform === 'win32' || run.pgid < 2 || processGroupExists(run.pgid))) continue;
    const cmdTicket = ops.getKv<RunCommandTicket>(runCommandTicketKey(run.id));
    const key = projectTicket ? projectCommandTicketKey(run.id) : cmdTicket ? runCommandTicketKey(run.id) : workspaceEditTicketKey(run.id);
    const ticket = writeTicket ?? projectTicket ?? cmdTicket ?? ops.getKv<ReminderTicket>(reminderTicketKey(run.id)) ?? ops.getKv<WorkspaceEditTicket>(key);
    const payload = ops.getKv<ResumePayload>(resumePayloadKey(run.id));
    const input = ops.getKv<RunInput>(runInputKey(run.id));
    if (ticket?.state === 'claimed' || ticket?.state === 'unknown') {
      ops.inTransaction(() => {
        ops.setKv(key, { ...ticket, state: 'unknown' });
        tasks.markRunFailed(run.id, projectTicket ? '获批检查在中断前已认领，结果待人工核对。'
          : '审批操作在中断前已认领，结果待人工核对。Pegas 不会自动再次写入。');
      });
    } else if (payload && (ticket?.state === 'ready' || ticket?.state === 'applied' || (!ticket && hasContinuationInput(input)))) {
      tx.run(() => {
        const changed = tx.db.prepare(`UPDATE runs SET status = 'queued', started_at = NULL, pgid = NULL
          WHERE id = ? AND task_id = ? AND status = 'running' AND pgid IS ? AND (started_at IS NULL OR ? = 1)
            AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND active_run_id = runs.id AND status = 'running')`)
          .run(run.id, task.id, run.pgid, projectTicket || writeTicket ? 1 : 0, task.id).changes;
        if (changed) tasks.updateTaskStatusIfActiveRun(task.id, 'queued', run.id);
      });
    }
  }
}
