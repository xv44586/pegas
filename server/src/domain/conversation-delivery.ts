import { completePlan, planDigest, planRunKey } from './session-harness.js';
import type { SseHub } from '../api/sse-hub.js';
import { reminderTicketKey, type ReminderTicket } from '../executor/reminder-approval.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ArtifactRow, TaskRepository } from '../storage/repositories/task-repo.js';
import { PrivacyMasker } from './privacy-masker.js';
import type { TurnCheckReport, UsageReceipt } from './turn-checks.js';

interface ConversationDeliveryDeps {
  tasks: TaskRepository;
  ops: OpsRepository;
  sse: SseHub;
  alwaysOn?: AlwaysOnRepository;
  notify?: (text: string) => void;
}

export function publishWorkerDelivery(
  { tasks, ops, sse, alwaysOn, notify }: ConversationDeliveryDeps,
  {
    taskId,
    runId,
    markdown,
    turnChecks,
    usageReceipt,
    projectArtifacts = [],
  }: {
    taskId: string;
    runId: string;
    markdown: string;
    turnChecks?: TurnCheckReport;
    usageReceipt?: UsageReceipt;
    projectArtifacts?: ArtifactRow[];
  },
): string | null {
  const planning = ops.getKv(planRunKey(runId));
  if (planning && !completePlan(markdown)) throw new Error('方案缺少目标、实施步骤或验收条件，请重新生成。');
  const eventId = `delivery:${runId}`;
  const createdAt = new Date().toISOString();
  const reminder = ops.getKv<ReminderTicket>(reminderTicketKey(runId));
  const summaryText = ops.inTransaction(() => {
    if (!tasks.completeActiveRun(taskId, runId, markdown, createdAt)) return null;
    for (const artifact of projectArtifacts) tasks.insertArtifact(artifact);
    const task = tasks.getTask(taskId)!;
    const origin = tasks.findTaskOriginMessage(taskId);
    const metrics = tasks.getRunDeliveryMetrics(runId, createdAt);
    const appended = tasks.insertTimelineEvent({
      id: eventId, taskId, runId, turnId: task.activeTurnId, sourceChannel: origin?.sourceChannel ?? 'web', externalMessageId: null,
      kind: 'delivery_card', content: markdown, steerConsumedByRunId: null,
      metadata: {
        ...(planning ? { planDigest: planDigest(new PrivacyMasker().mask(markdown)) } : {}),
        title: task.title, replySource: tasks.getRunReplySource(taskId, runId),
        originEventId: origin?.id ?? null,
        durationMs: metrics.durationMs,
        toolCount: metrics.toolCount,
        ...(turnChecks ? { turnChecks } : {}),
        ...(usageReceipt ? { usageReceipt } : {}),
      },
      createdAt,
    });
    if (!appended) throw new Error(`Delivery card already exists for ${runId}.`);
    const masker = new PrivacyMasker();
    const outboundTitle = masker.mask(task.title);
    const outboundMarkdown = masker.mask(markdown);
    const text = `✅ 任务完成 (${outboundTitle})：${outboundMarkdown.slice(0, 200)}`;
    alwaysOn?.enqueueOutbox({
      targetChannel: reminder && !reminder.noticeTelegramAccount ? 'web' : 'all',
      priority: 'normal', kind: 'delivery_card', taskId, runId, timelineEventId: eventId,
      dedupeKey: `deliv:${runId}`, summaryText: text, payload: { title: outboundTitle, markdown: outboundMarkdown, actions: [],
        reminderTelegramAccount: reminder?.noticeTelegramAccount ?? undefined },
    });
    return text;
  });
  if (summaryText === null) return null;
  sse.broadcast({ type: 'task_updated', taskId, status: 'completed' });
  sse.broadcast({ type: 'timeline_updated', eventId, taskId });
  if (!alwaysOn && !reminder) notify?.(summaryText);
  return createdAt;
}
