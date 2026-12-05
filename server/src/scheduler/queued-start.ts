import type { Run, RunPriority, Task } from '@pegas/contracts';
import { resolveUploadedAttachments, type UploadedAttachment } from '../api/upload-and-telegram.js';
import type { PegasConfig } from '../config.js';
import type { RunManager } from '../executor/run-manager.js';
import type { RunOptions } from '../executor/run-manager-helpers.js';
import { bindRunWorkspacePolicy, type ApprovalPolicy } from '../domain/workspace-policy.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

export const queuedStartKey = (runId: string) => `run.queued_start.${runId}`;
type QueuedStart = { instruction?: string; attachments?: UploadedAttachment[]; priority: RunPriority; options: RunOptions };

export function rememberQueuedStart(ops: OpsRepository, tasks: TaskRepository, task: Task, runId: string, start: QueuedStart, policy: ApprovalPolicy) {
  ops.inTransaction(() => {
    tasks.writeAheadQueuedRun(task, runId, { ...start.options, triggerInstruction: start.options.triggerInstruction ?? start.instruction });
    bindRunWorkspacePolicy(ops, runId, policy);
    ops.setKv(queuedStartKey(runId), start);
  });
}

export async function recoverQueuedStart(config: PegasConfig, ops: OpsRepository, tasks: TaskRepository, runner: RunManager, run: Run) {
  const input = ops.getKv<QueuedStart>(queuedStartKey(run.id));
  const task = run.taskId ? tasks.getTask(run.taskId) : null;
  if (!input || task?.status !== 'queued' || task.activeRunId !== run.id) return;
  const attachments = resolveUploadedAttachments(config.inboxFilesDir, input.attachments ?? [], ops);
  await runner.startRun(task, run.id, input.instruction, attachments, input.priority, { ...input.options, durableQueue: true });
}
