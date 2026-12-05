import type { BridgeHandbackInput, WorkerHandbackReceipt } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { HttpError } from './errors.js';
import { sanitizeSteerText } from './steering-evidence.js';

interface HandbackStores {
  tasks: TaskRepository;
  ops: OpsRepository;
  sse: SseHub;
}

export function recordWorkerHandback(
  { tasks, ops, sse }: HandbackStores,
  { eventId: originEventId }: BridgeHandbackInput,
  { taskId, runId }: { taskId: string; runId: string },
): { eventId: string } {
  const eventId = `ev-handback-${originEventId}`;
  const created = ops.inTransaction(() => {
    const task = tasks.getTask(taskId);
    const run = tasks.getRun(runId);
    if (task?.activeRunId !== runId || task.status !== 'running' || run?.taskId !== taskId || run.status !== 'running') {
      throw new HttpError(409, 'run_changed', '当前执行轮次已变化。');
    }
    const origin = tasks.getTimelineEventById(originEventId);
    if (origin?.kind !== 'user_message' || origin.taskId !== taskId || origin.steerConsumedByRunId !== runId
      || origin.metadata.queuedForAfterRunId !== runId || origin.metadata.v3SteerStatus !== 'applied'
      || origin.metadata.followUpMode !== 'steer' || (origin.sourceChannel !== 'web' && origin.sourceChannel !== 'telegram')) {
      throw new HttpError(409, 'handback_origin_unavailable', '只能退回当前轮已收到的用户插话。');
    }
    if (tasks.getTimelineEventById(eventId)) return false;
    const title = sanitizeSteerText(task.title).replace(/\s+/gu, ' ').slice(0, 80);
    const preview = sanitizeSteerText(origin.content).replace(/\s+/gu, ' ').slice(0, 120);
    if (!tasks.insertTimelineEvent({
      id: eventId, taskId: null, runId: null, kind: 'assistant_reply', sourceChannel: origin.sourceChannel,
      externalMessageId: null, steerConsumedByRunId: null, createdAt: new Date().toISOString(),
      content: '这条跟进超出了来源事项的范围。请在主对话重新发送，并指定目标事项或说明要新建事项。',
      metadata: { replyToEventId: originEventId, workerHandback: { taskId, runId, originEventId, title, preview } satisfies WorkerHandbackReceipt },
    })) throw new Error('Could not persist the handback receipt.');
    ops.appendAudit({
      taskId, runId, entryType: 'worker_handback', summary: '跟进已退回主对话',
      detail: { originEventId, receiptEventId: eventId },
    });
    return true;
  });
  if (created) sse.broadcast({ type: 'timeline_updated', eventId, taskId: null });
  return { eventId };
}
