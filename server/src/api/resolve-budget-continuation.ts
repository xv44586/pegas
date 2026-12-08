import { randomUUID } from 'node:crypto';
import { BudgetDecisionSchema, BudgetPauseSchema } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import { bindRunWorkspacePolicy, runWorkspacePolicy } from '../domain/workspace-policy.js';
import { formatBudgetProgress } from '../executor/worker-step-budget.js';
import { dispatchQueuedResume, hasContinuationInput, resumePayloadKey, runInputKey, type RunInput } from '../scheduler/approval-resume.js';
import type { ServerDeps } from './server.js';

export function resolveBudgetContinuation(deps: ServerDeps, id: string, input: unknown): { resumedRunId: string | null } {
  const decision = BudgetDecisionSchema.safeParse(input);
  if (!decision.success) throw new HttpError(400, 'invalid_budget_decision', '请填写有效的缩小范围或追加步数（1–100）。');
  const { ops, tasks, sse, runManager } = deps;
  if (!ops) throw new HttpError(503, 'budget_unavailable', '预算决策暂不可用。');
  const choice = decision.data;
  if (choice.action !== 'accept_partial' && !runManager) throw new HttpError(503, 'budget_unavailable', 'Worker 暂不可用。');
  const result = ops.inTransaction(() => {
    const approval = ops.listPendingApprovals().find((entry) => entry.id === id && entry.actionKind === 'budget_override');
    const task = approval && tasks.getTask(approval.taskId);
    if (!approval || task?.status !== 'waiting_continue' || task.activeRunId !== approval.runId) {
      throw new HttpError(409, 'budget_decision_changed', '这次预算决策已处理或已过期。');
    }
    if (choice.action !== 'accept_partial'
      && ops.dailySpendUsd(new Date(Date.now() - 86_400_000).toISOString()) >= deps.config.maxDailyUsd) {
      throw new HttpError(409, 'daily_budget_reached', '每日费用预算已用完，当前仍可接受部分结果。');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(approval.payloadPreview)?.budgetPause;
    } catch {
      throw new HttpError(409, 'budget_decision_changed', '这次预算决策的断点不可用。');
    }
    const pause = BudgetPauseSchema.safeParse(payload);
    if (!pause.success) throw new HttpError(409, 'budget_decision_changed', '这次预算决策的断点不可用。');
    const previous = tasks.listRunsByTask(task.id).find((run) => run.id === approval.runId);
    if (previous?.status !== 'waiting_approval') throw new HttpError(409, 'budget_decision_changed', '原运行已发生变化。');
    const now = new Date().toISOString();
    let nextRunId: string | null = null;
    let eventId: string | null = null;
    if (choice.action === 'accept_partial') {
      tasks.updateTaskStatus(task.id, 'completed');
      eventId = `budget-accepted:${previous.id}`;
      const origin = tasks.findTaskOriginMessage(task.id);
      const markdown = `**已接受部分结果**\n\n${formatBudgetProgress(pause.data.progress)}`;
      tasks.insertTimelineEvent({
        id: eventId, taskId: task.id, runId: previous.id, turnId: previous.turnId, sourceChannel: origin?.sourceChannel ?? 'web', externalMessageId: null,
        kind: 'delivery_card', content: markdown,
        steerConsumedByRunId: null, metadata: { title: task.title, replySource: tasks.getRunReplySource(task.id, previous.id), partial: true, originEventId: origin?.id ?? null }, createdAt: now,
      });
      deps.alwaysOn?.enqueueOutbox({
        targetChannel: 'all', priority: 'normal', kind: 'delivery_card', taskId: task.id, runId: previous.id,
        timelineEventId: eventId, dedupeKey: `deliv:${previous.id}`,
        summaryText: `✅ 已接受部分结果 (${task.title})`, payload: { title: task.title, markdown, actions: [] },
      });
    } else {
      nextRunId = `run-${randomUUID().slice(0, 8)}`;
      if (choice.action === 'narrow_scope') tasks.updateTaskGoal(task.id, choice.scope);
      tasks.incrementReopened(task.id, nextRunId);
      tasks.updateTaskStatus(task.id, 'queued', nextRunId);
      const triggerInstruction = choice.action === 'narrow_scope' ? choice.scope : `追加 ${choice.steps} 次工具调用`;
      const scope = choice.action === 'narrow_scope' ? '只完成用户指定的新范围。' : '延续当前目标。';
      const source = pause.data.workerReported ? '上轮 Worker 汇报' : '上轮已观察到的工具结果';
      const resumeNote = `${scope}请从断点继续，避免重复已完成的工作。\n\n${source}\n${formatBudgetProgress(pause.data.progress)}`;
      const maxToolSteps = choice.action === 'extend' ? choice.steps : undefined;
      const input = ops.getKv<RunInput>(runInputKey(previous.id));
      if (hasContinuationInput(input)) ops.setKv(runInputKey(nextRunId), {
        ...input, redirectedGoal: choice.action === 'narrow_scope' ? choice.scope : input.redirectedGoal,
      } satisfies RunInput);
      ops.setKv(resumePayloadKey(nextRunId), {
        kind: 'budget',
        resumeNote,
        maxToolSteps,
        resumeFromRunId: previous.id,
        parentRunId: previous.id,
        triggerInstruction,
      });
      tasks.insertRun({
        id: nextRunId, taskId: task.id, turnId: previous.turnId ?? previous.id, executorId: task.executorId, executionMode: 'standard',
        status: 'queued', parentRunId: previous.id, triggerKind: 'resume_child', triggerInstruction,
        pgid: null, leaseExpiresAt: null, branchName: previous.branchName,
        worktreePath: previous.worktreePath, worktreeCleanedAt: null, executorSessionRef: null,
        contextSnapshotPath: null, summary: null, errorMessage: null, startedAt: null, finishedAt: null, createdAt: now,
      });
      if (deps.config.piRpcBinary) bindRunWorkspacePolicy(ops, nextRunId, deps.settings?.getStored().approvalPolicy ?? 'ask',
        runWorkspacePolicy(ops, previous.id));
    }
    ops.resolveApproval(id, 'approved', JSON.stringify(choice), nextRunId);
    ops.appendAudit({ taskId: task.id, runId: previous.id, entryType: 'tool_budget_resolved', summary: choice.action, detail: { ...choice, nextRunId } });
    return { task: tasks.getTask(task.id)!, nextRunId, eventId, previous, pause: pause.data };
  });
  sse.broadcast({ type: 'task_updated', taskId: result.task.id, status: result.task.status });
  if (result.eventId) sse.broadcast({ type: 'timeline_updated', eventId: result.eventId, taskId: result.task.id });
  if (result.nextRunId && runManager) {
    const run = tasks.getRun(result.nextRunId)!;
    void dispatchQueuedResume({ config: deps.config, tasks, ops, runManager, sse }, run)
      .catch((error: unknown) => console.error('[pegas] Budget resume dispatch failed.', error));
  }
  return { resumedRunId: result.nextRunId };
}
