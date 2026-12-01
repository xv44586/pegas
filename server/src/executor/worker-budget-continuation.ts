import type { BudgetPause, Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import { writeProgressCheckpoint } from '../domain/progress-checkpoint.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { formatBudgetProgress, type WorkerStepBudget } from './worker-step-budget.js';

interface BudgetContinuationDeps {
  tasks: TaskRepository;
  ops: OpsRepository;
  sse: SseHub;
  artifactsDir: string;
  alwaysOn?: AlwaysOnRepository;
}

export function publishBudgetProgress(
  tasks: TaskRepository, sse: SseHub, task: Task, runId: string, budget: WorkerStepBudget, warning = false,
): void {
  const progress = warning ? budget.fallback(task.clarifiedGoal ?? task.intent) : budget.report;
  if (!progress) return;
  const id = `${warning ? 'budget-warning' : 'budget-progress'}:${runId}`;
  const heading = warning ? `工具调用已用 ${budget.steps}/${budget.limit}，已请求 Worker 汇报。以下是当前可确认的工具记录。` : 'Worker 进展汇报';
  const inserted = tasks.insertTimelineEvent({
    id, taskId: task.id, runId, sourceChannel: 'web', externalMessageId: null, kind: 'budget_progress',
    content: `**${heading}**\n\n${formatBudgetProgress(progress)}`, steerConsumedByRunId: null, metadata: { title: task.title },
    createdAt: new Date().toISOString(),
  });
  if (inserted) sse.broadcast({ type: 'timeline_updated', eventId: id, taskId: task.id });
}

export function parkWorkerAtToolBudget(
  deps: BudgetContinuationDeps, task: Task, runId: string, budget: WorkerStepBudget,
): void {
  const { tasks, ops, sse } = deps;
  const current = tasks.getTask(task.id);
  if (current?.status !== 'running' || current.activeRunId !== runId) return;
  const run = tasks.listRunsByTask(task.id).find((entry) => entry.id === runId);
  if (run?.status !== 'running') return;
  const id = `budget:${runId}`;
  const now = new Date().toISOString();
  const progress = budget.snapshot(task.clarifiedGoal ?? task.intent);
  const budgetPause: BudgetPause = { steps: budget.steps, limit: budget.limit, progress, workerReported: Boolean(budget.report) };
  const summary = budget.steps >= budget.limit
    ? `工具调用已达到本轮上限（${budget.steps}/${budget.limit}）。`
    : `Worker 已在工具预算用完前保存进度（${budget.steps}/${budget.limit}）。`;
  const partial = formatBudgetProgress(progress);
  writeProgressCheckpoint(deps.artifactsDir, {
    taskId: task.id, runId, executorId: run.executorId, status: 'parked_for_approval',
    completedSteps: progress.completed, remainingSteps: progress.remaining,
    keyDecisions: [], blockedReason: summary, pendingApprovalId: id,
    executorSessionRef: run.executorSessionRef, updatedAt: now,
  });
  ops.inTransaction(() => {
    tasks.finishRun(runId, 'waiting_approval', partial, null);
    tasks.updateTaskStatus(task.id, 'waiting_continue');
    ops.createApproval({
      id, taskId: task.id, runId, actionKind: 'budget_override', summary,
      payloadPreview: JSON.stringify({ budgetPause }), status: 'pending', createdAt: now,
    });
    ops.appendAudit({ taskId: task.id, runId, entryType: 'tool_budget_parked', summary, detail: budgetPause });
    const notifyText = `⏸ 工具预算暂停 (${task.title})：${summary}`;
    deps.alwaysOn?.enqueueOutbox({
      targetChannel: 'all', priority: 'urgent', kind: 'approval_request', taskId: task.id, runId,
      timelineEventId: null, dedupeKey: `apr:${id}`, summaryText: notifyText,
      payload: { title: task.title, markdown: `${notifyText}\n\n${partial}`, actions: [] },
    });
  });
  sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'waiting_continue' });
  sse.broadcast({ type: 'approval_requested', approvalId: id, taskId: task.id, summary });
}
