import type { Run } from '@pegas/contracts';
import { resolveUploadedAttachments, type UploadedAttachment } from '../api/upload-and-telegram.js';
import type { PegasConfig } from '../config.js';
import type { RunManager } from '../executor/run-manager.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';

export const routedRunPrefix = 'run-routed-';
export const isQueuedRoutedRun = (run: Run) => run.status === 'queued' && run.id.startsWith(routedRunPrefix);

export async function recoverRoutedRun(config: PegasConfig, tasks: TaskRepository, runManager: Pick<RunManager, 'startRun'>, run: Run, ops?: OpsRepository): Promise<void> {
  const task = run.taskId ? tasks.getTask(run.taskId) : null;
  if (task?.status !== 'queued' || task.activeRunId !== run.id) {
    tasks.markRunFailed(run.id, 'Routed message run is no longer current.');
    return;
  }
  const origin = tasks.findTaskOriginMessage(task.id);
  const event = origin && tasks.getTimelineEventById(origin.id);
  try {
    if (!event || event.runId !== run.id) throw new Error('Routed message is missing.');
    const refs = event.metadata.attachments as UploadedAttachment[] | undefined;
    const attachments = resolveUploadedAttachments(config.inboxFilesDir, refs ?? [], ops);
    await runManager.startRun(task, run.id, undefined, attachments, 'human', { durableQueue: true });
  } catch {
    tasks.markRunFailed(run.id, '无法恢复待运行事项或附件。请检查附件后重试。');
  }
}
