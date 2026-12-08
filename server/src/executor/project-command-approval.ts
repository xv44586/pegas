import { createHash, randomUUID } from 'node:crypto';
import type { DecisionContext, Project, Task } from '@pegas/contracts';
import { hasApprovalBidiControls, verifyApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import type { ApprovalRecord, OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { ExecutorHandle } from './adapter.js';
import { projectCheckRuleScope } from './project-check-rules.js';
import { recordWorkerApproval } from './run-approval.js';

const prefix = 'project-command:';
const masker = new PrivacyMasker();
const requestKey = (id: string) => `approval.project_command.${id}`;
export const projectCommandTicketKey = (runId: string) => `approval.project_command_ticket.${runId}`;
const optOutKey = (turnId: string) => `approval.project_command_skipped.${turnId}`;
export const isProjectCommandApproval = (id: string) => id.startsWith(prefix);

export interface ProjectCommandProfile {
  name: string;
  image: string;
  command: [string, ...string[]];
  timeoutSeconds: number;
  id?: string;
  preauthorize?: boolean;
}

export interface ProjectCommandPlan {
  summary: string;
  root: string;
  sourceDigest: string;
  checks: ProjectCommandProfile[];
}

interface CommandRequest {
  taskId: string;
  projectId: string | null;
  plan: ProjectCommandPlan;
  parentRunId: string;
}

export interface ProjectCommandTicket {
  approvalId: string;
  taskId: string;
  state: 'ready' | 'claimed' | 'unknown';
}

function payload({ plan, projectId }: CommandRequest): string {
  const rawDetail = plan.checks.map(({ name, command, image }) => `${name}\n${JSON.stringify(command)}\n${image}`).join('\n\n') + `\n\n源码摘要 ${plan.sourceDigest}`;
  return JSON.stringify({
    decisionContext: {
      background: '本轮的工作区改动已就绪，项目配置还有额外检查。',
      decision: '核对并运行这组项目检查',
      impact: '检查在无网络的隔离副本中运行。附理由拒绝后，事项可继续并只运行必需检查。',
      rawDetail,
      riskLevel: 'medium',
      options: ['批准执行', '附理由拒绝', '中止事项'],
    } satisfies DecisionContext,
    projectId,
    sourceDigest: plan.sourceDigest,
    planDigest: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
  });
}

function loadRequest(ops: OpsRepository, approval: ApprovalRecord, task: Task): CommandRequest {
  const changed = () => new HttpError(409, 'project_command_changed', '原项目检查申请已无法核对，请重新运行事项。');
  const request = ops.getKv<CommandRequest>(requestKey(approval.id));
  if (request?.taskId !== task.id || request.projectId !== task.projectId || request.parentRunId !== approval.runId) throw changed();
  const preview = payload(request);
  if (hasApprovalBidiControls(preview) || !verifyApprovalLock(ops, approval, { candidate: { payloadPreview: preview } }).ok) throw changed();
  return request;
}

export function pendingCheckRuleScope(ops: OpsRepository, approval: ApprovalRecord, task: Task, policy: string,
  parked?: { project: Project | null; worktreesDir: string; homeDir: string }) {
  if (!isProjectCommandApproval(approval.id) || task.status !== 'waiting_approval' || task.activeRunId !== approval.runId) return;
  const { plan } = loadRequest(ops, approval, task);
  return projectCheckRuleScope(ops, task, approval.runId, plan.root, plan.checks, policy, parked);
}

export function bindProjectCommandTicket(ops: OpsRepository, approval: ApprovalRecord, task: Task, runId: string) {
  loadRequest(ops, approval, task);
  ops.setKv(projectCommandTicketKey(runId), { approvalId: approval.id, taskId: task.id, state: 'ready' } satisfies ProjectCommandTicket);
}

export function skipAdditionalProjectChecks(ops: OpsRepository, turnId: string) {
  ops.setKv(optOutKey(turnId), true);
}

export function projectCommandControl(deps: Parameters<typeof recordWorkerApproval>[0], task: Task, runId: string, afterCommit: () => void) {
  const { ops, tasks } = deps;
  return {
    resuming: Boolean(ops.getKv(projectCommandTicketKey(runId))),
    skipped: () => Boolean(ops.getKv(optOutKey(tasks.getRun(runId)?.turnId ?? runId))),
    park(plan: ProjectCommandPlan) {
      const request: CommandRequest = { taskId: task.id, projectId: task.projectId, parentRunId: runId, plan };
      const preview = payload(request);
      if (Buffer.byteLength(preview) > 12_000 || masker.mask(preview) !== preview || hasApprovalBidiControls(preview)
        || plan.checks.some(({ command }) => command.some((arg) => /[\x00-\x1f\x7f]/.test(arg)))) {
        throw new HttpError(413, 'project_command_preview_invalid', '请简化项目检查参数，让审批卡能完整展示本次操作。');
      }
      const approvalId = prefix + randomUUID();
      recordWorkerApproval(deps, task, runId, {
        type: 'approval_needed', approvalId, actionKind: 'system_change',
        summary: '项目额外检查需要批准。', payloadPreview: preview,
      }, [], { persist: () => ops.setKv(requestKey(approvalId), request), afterCommit });
    },
    claim: () => ops.inTransaction(() => {
      const key = projectCommandTicketKey(runId);
      const ticket = ops.getKv<ProjectCommandTicket>(key);
      const approval = ticket && ops.getApproval(ticket.approvalId);
      const current = tasks.getTask(task.id);
      const run = tasks.getRun(runId);
      if (ticket?.state !== 'ready' || ticket.taskId !== task.id || approval?.status !== 'approved' || approval.consumedByRunId !== runId
        || current?.activeRunId !== runId || current.status !== 'running' || run?.taskId !== task.id || run.status !== 'running'
        || run.parentRunId !== approval.runId) {
        throw new HttpError(409, 'project_command_ticket_invalid', '项目检查已认领或审批已失效，请查看上一轮结果。');
      }
      const { plan } = loadRequest(ops, approval, current);
      ops.setKv(key, { ...ticket, state: 'claimed' } satisfies ProjectCommandTicket);
      return plan;
    }),
  };
}

/** Internal continuation reserves the existing Run slot without launching a model or a process. */
export function projectCommandWorker(ops: OpsRepository, runId: string): ExecutorHandle | undefined {
  if (!ops.getKv(projectCommandTicketKey(runId))) return;
  const unavailable = async () => { throw new Error('当前轮次正在执行已批准的项目检查。'); };
  return {
    pgid: null, async cancel() {},
    steer: unavailable, resolveApproval: unavailable,
    async *events() { throw new Error('当前轮次缺少项目检查续跑入口。'); },
  };
}
