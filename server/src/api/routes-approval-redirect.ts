import { randomUUID } from 'node:crypto';
import { restrictWorkspacePolicy } from '../domain/workspace-policy.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Run, Task } from '@pegas/contracts';
import { z } from 'zod';
import { workspaceSelectionDigest } from '../domain/workspace-selection.js';
import { isProjectCommandApproval, skipAdditionalProjectChecks } from '../executor/project-command-approval.js';
import { HttpError } from '../domain/errors.js';
import { dispatchQueuedResume, queueParkedResume, runInputKey, type RunInput } from '../scheduler/approval-resume.js';
import { routedFollowUpKey, type RoutedFollowUps } from '../scheduler/routed-message-runs.js';
import { routingAccount, routingSource, type RoutingSource } from './routes-v3-clarification.js';
import type { ServerDeps } from './server.js';
import { resolveUploadedAttachments, type UploadedAttachment } from './upload-and-telegram.js';

const stateSchema = z.object({
  approvalId: z.string(), originEventId: z.string(), parentRunId: z.string(), account: z.string(),
  projectId: z.string().nullable(), workspace: z.string(), instruction: z.string().optional(),
  status: z.enum(['pending', 'confirmed']), resumedRunId: z.string().optional(),
});
const confirmationSchema = z.object({ sourceChannel: z.enum(['web', 'telegram']).optional(), telegramChatId: z.string().optional() }).strict();
const reply = '这件事项仍在等待审批。你可以放弃原申请并按这条新指令继续。';

function closed(): HttpError {
  return new HttpError(409, 'approval_redirect_closed', '原审批或事项已变化。请查看最新状态后再决定。');
}

function workspaceDigest(deps: ServerDeps, task: Task): string {
  const project = task.projectId ? deps.projects.getById(task.projectId) : null;
  return workspaceSelectionDigest(task, project);
}

export function stageApprovalRedirect(
  deps: ServerDeps, task: Task, source: RoutingSource, account: string, recordOrigin: (runId: string) => string,
): { id: string; originEventId: string; reply: string } {
  const parent = task.activeRunId && deps.tasks.getCurrentParkedRun(task, task.activeRunId, 'waiting_approval');
  const approvals = parent && deps.ops?.listPendingApprovals().filter((approval) => approval.runId === parent.id
    && approval.taskId === task.id && approval.actionKind !== 'budget_override');
  if (!parent || !approvals || approvals.length !== 1) {
    throw new HttpError(409, 'route_target_paused', '请先处理这件事项的审批。');
  }
  const originEventId = recordOrigin(parent.id);
  const instruction = deps.tasks.getTimelineEventById(originEventId)?.content;
  const id = `ev-${randomUUID()}`;
  const state: z.infer<typeof stateSchema> = { approvalId: approvals[0]!.id, originEventId, parentRunId: parent.id,
    account, projectId: task.projectId, workspace: workspaceDigest(deps, task), instruction, status: 'pending' };
  if (!deps.tasks.insertTimelineEvent({
    id, taskId: task.id, runId: parent.id, turnId: parent.turnId ?? parent.id, sourceChannel: source, externalMessageId: null,
    kind: 'assistant_reply', content: reply, steerConsumedByRunId: null, createdAt: new Date().toISOString(),
    metadata: { replyToEventId: originEventId, approvalRedirect: state },
  })) throw new HttpError(409, 'message_id_conflict', '无法保存这条改方向提案，请查看当前事项。');
  return { id, originEventId, reply };
}

function collectAttachments(deps: ServerDeps, from: Run, extra: UploadedAttachment[]): UploadedAttachment[] {
  const record = deps.ops?.getKv<RunInput>(runInputKey(from.id));
  const followUps = deps.ops?.getKv<RoutedFollowUps>(routedFollowUpKey(from.id));
  const origin = deps.tasks.findRunOrigin(from.id);
  const previous = record?.attachments ?? (followUps ? followUps.eventIds.flatMap((id) => {
    const event = deps.tasks.getTimelineEventById(id);
    return event?.taskId === from.taskId && event.steerConsumedByRunId === followUps.originalRunId
      ? (event.metadata.attachments as UploadedAttachment[] | undefined) ?? [] : [];
  }) : (origin?.metadata.attachments as UploadedAttachment[] | undefined) ?? []);
  const refs = new Map([...previous, ...extra].map((ref) => [ref.id, ref]));
  return resolveUploadedAttachments(deps.config.inboxFilesDir, [...refs.values()], deps.ops);
}

export function confirmApprovalRedirect(req: IncomingMessage, res: ServerResponse, deps: ServerDeps, id: string, input: unknown): void {
  const { config, ops, tasks, sse, runManager } = deps;
  if (!config.piRpcBinary || !ops) throw new HttpError(404, 'not_found', '找不到改方向确认入口。');
  const parsed = confirmationSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, 'invalid_redirect_confirmation', '请从原来的确认卡操作。');
  const source = routingSource(req, deps, parsed.data.sourceChannel);
  const account = routingAccount(source, parsed.data.telegramChatId);
  const result = deps.tx.run(() => {
    const prompt = tasks.getTimelineEventById(id);
    const check = stateSchema.safeParse(prompt?.metadata.approvalRedirect);
    if (!prompt?.taskId || prompt.kind !== 'assistant_reply' || prompt.sourceChannel !== source || !check.success || check.data.account !== account) {
      throw new HttpError(404, 'approval_redirect_not_found', '找不到这张确认卡。');
    }
    const state = check.data;
    const task = tasks.getTask(prompt.taskId);
    if (!task) throw closed();
    if (state.status === 'confirmed' && state.resumedRunId) return { task, runId: state.resumedRunId };
    if (!runManager) throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
    const parent = tasks.getCurrentParkedRun(task, state.parentRunId, 'waiting_approval');
    const approval = ops.getApproval(state.approvalId);
    const origin = tasks.getTimelineEventById(state.originEventId);
    if (!parent || task.projectId !== state.projectId || workspaceDigest(deps, task) !== state.workspace
      || approval?.status !== 'pending' || approval.taskId !== task.id || approval.runId !== parent.id
      || origin?.kind !== 'user_message' || origin.taskId !== task.id || origin.metadata.approvalRedirectForRunId !== parent.id
      || origin.sourceChannel !== source || origin.metadata.supersededByEventId) throw closed();
    const attachments = collectAttachments(deps, parent, (origin.metadata.attachments ?? []) as UploadedAttachment[]);
    if (!ops.expireApproval(approval.id, '用户确认放弃本次申请并按新指令继续。')) throw closed();
    if (isProjectCommandApproval(approval.id)) skipAdditionalProjectChecks(ops, parent.turnId ?? parent.id);
    const policy = restrictWorkspacePolicy(deps.settings?.getStored().approvalPolicy ?? 'ask', origin.metadata.workspacePolicy);
    const resumed = queueParkedResume({ ops, tasks, policy }, task, parent, {
      kind: 'approval_redirect', triggerInstruction: origin.content,
      resumeNote: '用户已放弃上一轮待批准的操作。请按当前目标继续，任何需要审批的操作须重新申请。',
    }, { ...ops.getKv<RunInput>(runInputKey(parent.id)), attachments, redirectedGoal: origin.content });
    deps.alwaysOn?.suppressRunDecisionNotifications(parent.id);
    deps.deskRepo?.resolveApprovalSnapshot(parent.id, 'rejected', '已按新指令继续。');
    tasks.updateTimelineEventMetadata(prompt.id, { approvalRedirect: { ...state, status: 'confirmed', resumedRunId: resumed.run.id } });
    tasks.updateTimelineEventMetadata(origin.id, { approvalRedirectRunId: resumed.run.id });
    ops.appendAudit({ taskId: task.id, runId: parent.id, entryType: 'approval_redirect',
      summary: '放弃本次审批并按用户的新指令续跑', detail: { approvalId: approval.id, originEventId: origin.id, resumedRunId: resumed.run.id } });
    return { task: resumed.task, runId: resumed.run.id, run: resumed.run };
  });
  if (result.run && runManager) {
    sse.broadcast({ type: 'task_updated', taskId: result.task.id, status: 'queued' });
    sse.broadcast({ type: 'timeline_updated', taskId: result.task.id, eventId: id });
    void dispatchQueuedResume({ config, ops, tasks, runManager, sse }, result.run)
      .catch((error: unknown) => console.error('[pegas] Approval redirect dispatch failed.', error));
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ task: result.task, resumedRunId: result.runId, route: 'task', reply: '已放弃原审批并提交新指令。' }));
}
