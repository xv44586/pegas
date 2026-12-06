import { createHash, randomUUID } from 'node:crypto';
import type { DecisionContext, Task } from '@pegas/contracts';
import { classifyCommand, validateCommandInput } from '../bridge/command-policy.js';
import { runControlledCommand, type CommandRunResult } from '../bridge/command-runner.js';
import { hasApprovalBidiControls, verifyApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import type { ApprovalRecord, OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { recordWorkerApproval } from './run-approval.js';

const prefix = 'run-command:';
const masker = new PrivacyMasker();
const requestKey = (id: string) => `approval.run_command.${id}`;
export const runCommandTicketKey = (runId: string) => `approval.run_command_ticket.${runId}`;
export const isRunCommandApproval = (id: string) => id.startsWith(prefix);

export interface RunCommandRequest {
  taskId: string;
  projectId: string | null;
  parentRunId: string;
  command: string;
  cwd: string;
  timeoutSeconds?: number;
  reason?: string;
}

export interface RunCommandTicket {
  approvalId: string;
  state: 'ready' | 'claimed' | 'applied' | 'not_executed' | 'unknown';
  result?: CommandRunResult;
}

function buildPayload(req: RunCommandRequest): string {
  const cls = classifyCommand(req.command);
  const rawDetail = [
    `命令：${req.command}`,
    `工作目录：${masker.mask(req.cwd)}`,
    req.reason ? `说明：${masker.mask(req.reason)}` : null,
  ].filter(Boolean).join('\n');
  return JSON.stringify({
    tool: 'run_command',
    command: req.command,
    cwd: masker.mask(req.cwd),
    decisionContext: {
      background: req.reason ? masker.mask(req.reason) : `Worker 请求在当前工作区执行：${cls.summary}。`,
      decision: `执行命令：${req.command.slice(0, 120)}`,
      impact: cls.riskLevel === 'high'
        ? '该命令可能产生远端或外部副作用（如推送代码、创建 PR 或复合命令），请仔细核对完整命令后再批准。'
        : '该命令将在当前任务授权的工作目录内执行，退出码与脱敏输出会返回给 Worker 继续任务。',
      rawDetail,
      riskLevel: cls.riskLevel,
      options: ['批准执行', '附理由拒绝', '中止事项'],
    } satisfies DecisionContext,
    operationDigest: createHash('sha256').update(JSON.stringify(req)).digest('hex'),
  });
}

export function parkRunCommand(
  deps: Parameters<typeof recordWorkerApproval>[0],
  task: Task,
  runId: string,
  input: { command: string; cwd: string; timeoutSeconds?: number; reason?: string },
  stop: () => void,
  extraReason?: string,
): void {
  const command = validateCommandInput(input.command);
  const request: RunCommandRequest = {
    taskId: task.id, projectId: task.projectId, parentRunId: runId,
    command, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds,
    reason: [input.reason?.trim(), extraReason?.trim()].filter(Boolean).join(' ') || undefined,
  };
  const preview = buildPayload(request);
  if (Buffer.byteLength(preview) > 12_000 || hasApprovalBidiControls(preview)) {
    throw new HttpError(413, 'command_preview_invalid', '命令审批摘要超长或包含不安全控制字符，请简化命令。');
  }
  const approvalId = prefix + randomUUID();
  const completed = deps.tasks.listAuditByTask(task.id, 20)
    .filter((entry) => entry.runId === runId && entry.entryType === 'tool_call').reverse().map((entry) => entry.summary);
  recordWorkerApproval(deps, task, runId, {
    type: 'approval_needed', approvalId, actionKind: 'system_change',
    summary: `执行命令「${command.slice(0, 80)}」需要批准。`,
    payloadPreview: preview,
  }, completed, { persist: () => deps.ops.setKv(requestKey(approvalId), request), afterCommit: stop });
}

function loadRequest(ops: OpsRepository, approval: ApprovalRecord, task: Task): RunCommandRequest {
  const request = ops.getKv<RunCommandRequest>(requestKey(approval.id));
  if (request?.taskId !== task.id || request.projectId !== task.projectId || request.parentRunId !== approval.runId
    || !verifyApprovalLock(ops, approval, { candidate: { payloadPreview: buildPayload(request) } }).ok) {
    throw new HttpError(409, 'approval_operation_changed', '原命令审批已变化或与当前事项不匹配，请重新申请。');
  }
  return request;
}

export function bindRunCommandTicket(ops: OpsRepository, task: Task, approval: ApprovalRecord, runId: string): void {
  loadRequest(ops, approval, task);
  ops.setKv(runCommandTicketKey(runId), { approvalId: approval.id, state: 'ready' } satisfies RunCommandTicket);
}

function formatCommandOutcome(command: string, result: CommandRunResult): string {
  const parts = [
    `Pegas 已执行经批准的命令：\`${command}\``,
    `退出码：${result.exitCode ?? 'null'}${result.timedOut ? '（已超时中止）' : ''}，耗时：${result.durationMs}ms${result.truncated ? '（输出已截断）' : ''}`,
  ];
  if (result.stdout.trim()) parts.push(`STDOUT:\n${result.stdout.slice(0, 8000)}`);
  if (result.stderr.trim()) parts.push(`STDERR:\n${result.stderr.slice(0, 4000)}`);
  parts.push('请根据上述真实执行结果继续完成事项，不要重复执行已成功的同一命令。');
  return parts.join('\n\n');
}

export async function applyRunCommandTicket(
  ops: OpsRepository,
  tasks: TaskRepository,
  task: Task,
  runId: string,
  authorizeWorkspace: (() => { root: string; canEdit: boolean }) | undefined,
): Promise<string | undefined> {
  const key = runCommandTicketKey(runId);
  const claim = ops.inTransaction(() => {
    const ticket = ops.getKv<RunCommandTicket>(key);
    if (!ticket) return;
    if (ticket.state !== 'ready' && ticket.state !== 'applied') {
      throw new HttpError(409, 'approval_operation_unavailable', '已批准命令无法自动重试，请查看该次审批的执行结果。');
    }
    const approval = ops.getApproval(ticket.approvalId);
    const current = tasks.getTask(task.id);
    const run = tasks.getRun(runId);
    if (approval?.status !== 'approved' || approval.taskId !== task.id || approval.consumedByRunId !== runId
      || current?.activeRunId !== runId || current.status !== 'running' || run?.status !== 'running'
      || run.taskId !== task.id || run.parentRunId !== approval.runId) {
      throw new HttpError(409, 'approval_ticket_invalid', '命令审批票据与当前续跑轮次不匹配。');
    }
    const request = loadRequest(ops, approval, current);
    const permission = authorizeWorkspace?.();
    if (!permission || !permission.canEdit || permission.root !== request.cwd) {
      throw new HttpError(409, 'approval_ticket_invalid', '续跑轮次的工作目录或权限已变化，无法执行已批准命令。');
    }
    if (ticket.state === 'ready') ops.setKv(key, { ...ticket, state: 'claimed' });
    return { ticket, request };
  });
  if (!claim) return;
  const { ticket, request } = claim;
  let result = ticket.result;
  if (ticket.state === 'ready') {
    try {
      result = await runControlledCommand({ cwd: request.cwd, command: request.command, timeoutSeconds: request.timeoutSeconds });
    } catch (error) {
      ops.setKv(key, { ...ticket, state: error instanceof HttpError ? 'not_executed' : 'unknown' });
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, 'approval_command_unknown', '命令执行结果待核对。Pegas 已暂停该事项的自动执行。');
    }
    ops.inTransaction(() => {
      ops.setKv(key, { ...ticket, state: 'applied', result });
      ops.appendAudit({
        taskId: task.id, runId, entryType: 'run_command_applied',
        summary: `已执行获批命令「${request.command.slice(0, 80)}」(exit=${result!.exitCode ?? 'null'})`,
        detail: { approvalId: ticket.approvalId, exitCode: result!.exitCode, timedOut: result!.timedOut, durationMs: result!.durationMs },
      });
    });
  }
  return result ? formatCommandOutcome(request.command, result) : undefined;
}
