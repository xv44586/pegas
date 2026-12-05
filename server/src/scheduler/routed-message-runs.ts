import type { Run } from '@pegas/contracts';
import { resolveUploadedAttachments, type UploadedAttachment } from '../api/upload-and-telegram.js';
import type { PegasConfig } from '../config.js';
import { HttpError } from '../domain/errors.js';
import { carryQueuedSteering } from '../domain/steering-evidence.js';
import { bindRunWorkspacePolicy, runWorkspacePolicy, type ApprovalPolicy } from '../domain/workspace-policy.js';
import type { RunManager } from '../executor/run-manager.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TransactionManager } from '../storage/db.js';

export const routedRunPrefix = 'run-routed-';
export const isQueuedRoutedRun = (run: Run) => run.status === 'queued' && run.id.startsWith(routedRunPrefix);
export const routedFollowUpKey = (runId: string) => `router.followups.${runId}`;
export interface RoutedFollowUps { originalRunId: string; eventIds: string[] }

function followUpAttachments(config: PegasConfig, tasks: TaskRepository, ops: OpsRepository | undefined, taskId: string, followUps: RoutedFollowUps) {
  const refs = followUps.eventIds.flatMap((id) => {
    const origin = tasks.getTimelineEventById(id);
    if (origin?.taskId !== taskId || origin.steerConsumedByRunId !== followUps.originalRunId) {
      throw new HttpError(409, 'followup_missing', '找不到原跟进指令。请重新提交指令及附件。');
    }
    return (origin.metadata.attachments as UploadedAttachment[] | undefined) ?? [];
  });
  return resolveUploadedAttachments(config.inboxFilesDir, [...new Map(refs.map((ref) => [ref.id, ref])).values()], ops);
}

export function queueRoutedFollowUpRetry(
  { config, tasks, ops, policy }: { config: PegasConfig; tasks: TaskRepository; ops: OpsRepository; policy: ApprovalPolicy },
  taskId: string, failedRunId: string, runId: string, executorId?: string,
) {
  const followUps = ops.getKv<RoutedFollowUps>(routedFollowUpKey(failedRunId));
  if (!followUps) return null;
  const failed = tasks.getRun(failedRunId);
  if (failed?.taskId !== taskId || failed.status !== 'failed') throw new HttpError(409, 'run_changed', '请刷新后重试当前失败轮次。');
  followUpAttachments(config, tasks, ops, taskId, followUps);
  return ops.inTransaction(() => {
    const { nextTask } = tasks.claimTaskReopen(taskId, runId, {
      executorId, expectedActiveRunId: failedRunId, requireFailed: true, requireUnaccepted: true, targetStatus: 'queued',
    });
    tasks.writeAheadQueuedRun(nextTask, runId, { parentRunId: failed.parentRunId, triggerKind: 'retry_sibling', triggerInstruction: failed.triggerInstruction });
    bindRunWorkspacePolicy(ops, runId, policy, runWorkspacePolicy(ops, failedRunId));
    ops.setKv(routedFollowUpKey(runId), followUps);
    carryQueuedSteering(tasks, { taskId, runId: failedRunId }, runId);
    return { task: nextTask, run: tasks.getRun(runId)! };
  });
}

export function recoverCompletedFollowUps(tx: TransactionManager, runManager: Pick<RunManager, 'drainQueuedFollowUps'>): void {
  const rows = tx.db.prepare(`
    SELECT DISTINCT task.id, task.active_run_id FROM tasks task
    JOIN timeline_events event ON event.task_id = task.id
    WHERE task.status = 'completed' AND task.merged_at IS NULL AND task.active_run_id IS NOT NULL
      AND event.kind = 'user_message' AND event.steer_consumed_by_run_id IS NULL
      AND json_extract(event.metadata_json, '$.followUpMode') = 'append'
      AND json_extract(event.metadata_json, '$.followUpStatus') = 'queued'
      AND json_extract(event.metadata_json, '$.v3SteerStatus') IS NULL
  `).all();
  for (const row of rows) runManager.drainQueuedFollowUps(String(row.id), String(row.active_run_id));
}

export function recoverRoutedSteers(tx: TransactionManager, tasks: TaskRepository): void {
  tx.run(() => {
    const rows = tx.db.prepare(`
      SELECT origin.id FROM timeline_events AS origin
      LEFT JOIN timeline_events AS prompt ON prompt.id = json_extract(origin.metadata_json, '$.routingClarificationId')
      WHERE origin.kind = 'user_message' AND (
        json_extract(origin.metadata_json, '$.v3SteerStatus') IN ('dispatching', 'accepted', 'requesting')
        OR json_extract(prompt.metadata_json, '$.routingClarification.disposition') = '正在投递'
      )
    `).all();
    for (const row of rows) {
      const event = tasks.getTimelineEventById(String(row.id));
      if (!event) continue;
      const status = event.metadata.v3SteerStatus;
      const unsettled = status === 'dispatching' || status === 'accepted' || status === 'requesting';
      if (unsettled) {
        tasks.updateTimelineEventMetadata(event.id, { v3SteerStatus: 'unknown', v3SteerBatch: null });
      }
      if (typeof event.metadata.routingClarificationId !== 'string') continue;
      const prompt = tasks.getTimelineEventById(event.metadata.routingClarificationId);
      const state = prompt?.metadata.routingClarification as { status?: unknown; disposition?: unknown } | undefined;
      if (!prompt || state?.status !== 'consumed'
        || (!unsettled && !['正在投递', '已接收插话', '插话已送达'].includes(String(state.disposition)))) continue;
      const disposition = status === 'applied' ? '插话已应用'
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
    const followUps = ops?.getKv<RoutedFollowUps>(routedFollowUpKey(run.id));
    if (!followUps && event?.runId !== run.id) throw new Error('Routed message is missing.');
    const attachments = followUps ? followUpAttachments(config, tasks, ops, task.id, followUps)
      : resolveUploadedAttachments(config.inboxFilesDir, (event?.metadata.attachments as UploadedAttachment[] | undefined) ?? [], ops);
    if (event?.metadata.routedSupersede && run.parentRunId) {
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
