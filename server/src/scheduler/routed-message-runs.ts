import type { Run } from '@pegas/contracts';
import { resolveUploadedAttachments, type UploadedAttachment } from '../api/upload-and-telegram.js';
import type { PegasConfig } from '../config.js';
import type { RunManager } from '../executor/run-manager.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TransactionManager } from '../storage/db.js';

export const routedRunPrefix = 'run-routed-';
export const isQueuedRoutedRun = (run: Run) => run.status === 'queued' && run.id.startsWith(routedRunPrefix);

export function recoverRoutedSteers(tx: TransactionManager, tasks: TaskRepository): void {
  tx.run(() => {
    const rows = tx.db.prepare(`
      SELECT origin.id FROM timeline_events AS origin
      LEFT JOIN timeline_events AS prompt ON prompt.id = json_extract(origin.metadata_json, '$.routingClarificationId')
      WHERE origin.kind = 'user_message' AND (
        json_extract(origin.metadata_json, '$.v3SteerStatus') = 'dispatching'
        OR json_extract(prompt.metadata_json, '$.routingClarification.disposition') = '正在投递'
      )
    `).all();
    for (const row of rows) {
      const event = tasks.getTimelineEventById(String(row.id));
      if (!event) continue;
      if (event.metadata.v3SteerStatus === 'dispatching') {
        tasks.updateTimelineEventMetadata(event.id, { v3SteerStatus: 'unknown' });
      }
      if (typeof event.metadata.routingClarificationId !== 'string') continue;
      const prompt = tasks.getTimelineEventById(event.metadata.routingClarificationId);
      const state = prompt?.metadata.routingClarification as { status?: unknown; disposition?: unknown } | undefined;
      if (!prompt || state?.status !== 'consumed' || state.disposition !== '正在投递') continue;
      const disposition = event.metadata.v3SteerStatus === 'accepted' ? '插话已送达'
        : event.metadata.followUpMode === 'append' ? '已排队' : '未能确认插话是否送达。请查看当前轮进展。';
      tasks.updateTimelineEventMetadata(prompt.id, { routingClarification: { ...state, disposition } });
    }
  });
}

export async function recoverRoutedRun(
  config: PegasConfig, tasks: TaskRepository, runManager: Pick<RunManager, 'startRun' | 'cancel'>, run: Run, ops?: OpsRepository,
): Promise<void> {
  const task = run.taskId ? tasks.getTask(run.taskId) : null;
  if (task?.status !== 'queued' || task.activeRunId !== run.id) {
    tasks.markRunFailed(run.id, 'Routed message run is no longer current.');
    return;
  }
  const event = tasks.findRunOrigin(run.id);
  try {
    if (!event || event.runId !== run.id) throw new Error('Routed message is missing.');
    const refs = event.metadata.attachments as UploadedAttachment[] | undefined;
    const attachments = resolveUploadedAttachments(config.inboxFilesDir, refs ?? [], ops);
    if (event.metadata.routedSupersede && run.parentRunId) {
      await runManager.cancel(task.id, 'superseded', { expectedRunId: run.parentRunId, skipTaskStatusUpdate: true });
    }
    const instruction = run.triggerInstruction ?? undefined;
    await runManager.startRun(task, run.id, instruction, attachments, 'human', {
      durableQueue: true, ...(run.parentRunId ? { parentRunId: run.parentRunId, triggerKind: run.triggerKind, triggerInstruction: instruction } : {}),
    });
  } catch {
    tasks.markRunFailed(run.id, '无法恢复待运行事项或附件。请检查附件后重试。');
  }
}
