import type { SseHub } from '../api/sse-hub.js';
import { randomUUID } from 'node:crypto';
import type { Run, Task } from '@pegas/contracts';
import { resolveUploadedAttachments, type UploadedAttachment } from '../api/upload-and-telegram.js';
import type { PegasConfig } from '../config.js';
import { HttpError } from '../domain/errors.js';
import { bindRunWorkspacePolicy, runWorkspacePolicy, type ApprovalPolicy } from '../domain/workspace-policy.js';
import type { RunManager } from '../executor/run-manager.js';
import { projectCommandTicketKey } from '../executor/project-command-approval.js';
import { workspaceEditTicketKey } from '../executor/workspace-approval.js';
import { reminderTicketKey } from '../executor/reminder-approval.js';
import { externalWriteTicketKey } from '../mcp/external-write-approval.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

export interface ResumePayload {
  kind?: 'approval' | 'budget' | 'approval_redirect' | 'worker_clarification';
  resumeNote?: string;
  maxToolSteps?: number;
  resumeFromRunId?: string | null;
  grantedDirs?: string[];
  resumeSessionRef?: string | null;
  parentRunId?: string | null;
  triggerInstruction?: string | null;
}

export interface RunInput {
  attachments: UploadedAttachment[];
  redirectedGoal?: string;
  clarifications?: Array<{ question: string; answer: string }>;
}

interface Stores { tasks: TaskRepository; ops: OpsRepository }

export const resumePayloadKey = (runId: string) => `resume.payload.${runId}`;
export function hasContinuationInput(input: RunInput | null): input is RunInput {
  return Boolean(input?.redirectedGoal || input?.clarifications?.length || input?.attachments?.length);
}

export const runInputKey = (runId: string) => `run.input.${runId}`;

export function queueParkedResume(
  { tasks, ops, policy }: Stores & { policy?: ApprovalPolicy }, task: Task, parent: Run,
  payload: Pick<ResumePayload, 'grantedDirs' | 'triggerInstruction'> & { kind: 'approval' | 'approval_redirect' | 'worker_clarification'; resumeNote: string }, input?: RunInput,
): { task: Task; run: Run } {
  const clarification = payload.kind === 'worker_clarification';
  if (!tasks.getCurrentParkedRun(tasks.getTask(task.id), parent.id, clarification ? 'clarifying' : 'waiting_approval')) {
    throw clarification
      ? new HttpError(409, 'clarification_run_changed', '事项已离开此澄清轮次，请刷新后查看。')
      : new HttpError(409, 'approval_run_changed', '任务已离开此审批轮次，请刷新后查看。');
  }
  const run: Run = {
    id: `run-${randomUUID().slice(0, 8)}`,
    taskId: task.id, turnId: parent.turnId ?? parent.id,
    executorId: task.executorId, executionMode: task.executionMode, status: 'queued',
    parentRunId: parent.id, triggerKind: 'resume_child', triggerInstruction: payload.triggerInstruction ?? null,
    pgid: null, leaseExpiresAt: null, branchName: parent.branchName, worktreePath: parent.worktreePath, worktreeCleanedAt: null,
    executorSessionRef: parent.executorSessionRef, contextSnapshotPath: null, summary: null, errorMessage: null,
    startedAt: null, finishedAt: null, createdAt: new Date().toISOString(),
  };
  const previousInput = ops.getKv<RunInput>(runInputKey(parent.id));
  const nextInput = input ?? (hasContinuationInput(previousInput) ? previousInput : null);
  if (nextInput) ops.setKv(runInputKey(run.id), nextInput);
  ops.setKv(resumePayloadKey(run.id), { ...payload, parentRunId: parent.id, resumeFromRunId: parent.id, resumeSessionRef: parent.executorSessionRef });
  tasks.incrementReopened(task.id, run.id);
  tasks.updateTaskStatus(task.id, 'queued', run.id);
  tasks.insertRun(run);
  if (policy) bindRunWorkspacePolicy(ops, run.id, policy, runWorkspacePolicy(ops, parent.id));
  return { task: tasks.getTask(task.id)!, run };
}

export function claimDurableRun(ops: OpsRepository, tasks: TaskRepository, taskId: string, runId: string, trigger?: Run['triggerKind']): boolean {
  return ops.inTransaction(() => {
    if (!tasks.claimQueuedRun(taskId, runId)) return false;
    if (trigger === 'resume_child' && !hasContinuationInput(ops.getKv<RunInput>(runInputKey(runId)))
      && !ops.getKv(workspaceEditTicketKey(runId)) && !ops.getKv(projectCommandTicketKey(runId))
      && !ops.getKv(reminderTicketKey(runId))
      && !ops.getKv(externalWriteTicketKey(runId))) ops.deleteKv(resumePayloadKey(runId));
    return true;
  });
}

export async function dispatchQueuedResume(
  { config, tasks, ops, runManager, sse }: Stores & { config: PegasConfig; sse?: SseHub; runManager: Pick<RunManager, 'startRun'> }, run: Run,
): Promise<void> {
  const task = run.taskId ? tasks.getTask(run.taskId) : null;
  if (!task) return;
  const payload = ops.getKv<ResumePayload>(resumePayloadKey(run.id));
  if (!payload?.resumeNote || task.status !== 'queued' || task.activeRunId !== run.id) {
    if (tasks.getRun(run.id)?.status === 'queued') ops.inTransaction(() => {
      ops.deleteKv(resumePayloadKey(run.id));
      tasks.markRunFailed(run.id, '续跑缺少上下文或执行轮次已变化，请查看事项后重试。');
    });
    return;
  }
  const input = ops.getKv<RunInput>(runInputKey(run.id));
  let attachments: UploadedAttachment[] | undefined;
  try {
    if (!ops.getKv(projectCommandTicketKey(run.id)) && input?.attachments?.length) {
      attachments = resolveUploadedAttachments(config.inboxFilesDir, input.attachments, ops);
    }
  } catch {
    if (tasks.markRunFailed(run.id, '续跑附件已失效。请重新上传后发起新的指令。')) {
      sse?.broadcast({ type: 'task_updated', taskId: task.id, status: 'failed' });
      sse?.broadcast({ type: 'timeline_updated', taskId: task.id, eventId: `run-failed:${run.id}` });
    }
    return;
  }
  await runManager.startRun(task, run.id, payload.resumeNote, attachments, 'human', {
    durableQueue: true, maxToolSteps: payload.maxToolSteps,
    resumeFromRunId: payload.resumeFromRunId ?? payload.parentRunId ?? run.parentRunId ?? undefined,
    grantedDirs: payload.kind === 'approval_redirect' ? undefined : payload.grantedDirs?.length ? payload.grantedDirs : undefined,
    resumeSessionRef: payload.resumeSessionRef ?? run.executorSessionRef,
    parentRunId: payload.parentRunId ?? run.parentRunId, triggerKind: 'resume_child',
    triggerInstruction: payload.triggerInstruction ?? run.triggerInstruction,
  });
}
