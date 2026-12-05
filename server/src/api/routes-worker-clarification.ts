import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WorkerClarificationAnswerSchema } from '@pegas/contracts';
import { workspaceSelectionDigest } from '../domain/workspace-selection.js';
import { HttpError } from '../domain/errors.js';
import { bindTelegramPhotoTask } from '../channels/telegram/account.js';
import { attachmentFormat } from '../domain/uploaded-attachments.js';
import { readWorkerClarification } from '../executor/worker-clarification.js';
import { dispatchQueuedResume, queueParkedResume, runInputKey, type RunInput } from '../scheduler/approval-resume.js';
import { requireCurrentTelegramPhoto, routingAccount, routingClarificationKey, routingSource } from './routes-v3-clarification.js';
import type { ServerDeps } from './server.js';
import { resolveUploadedAttachments, type UploadedAttachment } from './upload-and-telegram.js';

const reply = '已收到答复，Pegas 将继续这件事项。';

export function answerWorkerClarification(req: IncomingMessage, res: ServerResponse, deps: ServerDeps, id: string, input: unknown): void {
  const { config, tasks, ops, alwaysOn, runManager, sse } = deps;
  if (!config.piRpcBinary || !ops) throw new HttpError(404, 'not_found', '找不到 Worker 澄清入口。');
  const parsed = WorkerClarificationAnswerSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, 'invalid_worker_clarification_answer', '请从原卡提交有效的答复。');
  const body = parsed.data;
  const source = routingSource(req, deps, body.sourceChannel);
  const account = routingAccount(source, body.telegramChatId);
  if (source === 'telegram' && (!body.replyToExternalMessageId?.startsWith(`tg:${body.telegramChatId}:`)
    || alwaysOn?.findWorkerClarificationNotification(body.replyToExternalMessageId) !== id)) {
    throw new HttpError(404, 'worker_clarification_not_found', '请回复原来的 Worker 澄清通知。');
  }
  const request = routingClarificationKey(account, body.clientMessageId, {
    workerClarificationId: id, text: body.text, attachments: body.attachments.map((attachment) => attachment.id),
  })!;
  const result = deps.tx.run(() => {
    const question = readWorkerClarification(tasks.getTimelineEventById(id));
    if (!question) throw new HttpError(404, 'worker_clarification_not_found', '找不到这张澄清卡。');
    const task = tasks.getTask(question.taskId);
    if (!task) throw new HttpError(404, 'worker_clarification_not_found', '找不到这张澄清卡。');
    const previous = ops.getKv<{ fingerprint: string }>(request.key);
    if (previous && previous.fingerprint !== request.fingerprint) {
      throw new HttpError(409, 'message_id_conflict', '同一消息标识已用于另一条消息。');
    }
    const resolution = question.resolution;
    if (resolution?.account === account && resolution.fingerprint === request.fingerprint && previous) {
      return { task, resumedRunId: resolution.resumedRunId, originEventId: resolution.answerEventId };
    }
    const run = tasks.getCurrentParkedRun(task, question.runId, 'clarifying');
    if (!run || resolution || question.projectId !== task.projectId || question.workspaceDigest !== workspaceSelectionDigest(task, task.projectId ? deps.projects.getById(task.projectId) : null)) {
      throw new HttpError(409, 'worker_clarification_closed', '这项澄清已处理或已失效，请查看事项当前状态。');
    }
    if (!runManager) throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
    const previousInput = ops.getKv<RunInput>(runInputKey(run.id));
    const fallback = tasks.findRunOrigin(run.id)?.metadata.attachments as UploadedAttachment[] | undefined;
    const refs = new Map([...(previousInput?.attachments ?? fallback ?? []), ...body.attachments].map((ref) => [ref.id, ref]));
    const attachments = resolveUploadedAttachments(config.inboxFilesDir, [...refs.values()], ops);
    if (source === 'telegram' && attachments.some(({ id, originalName }) =>
      body.attachments.some((ref) => ref.id === id) && attachmentFormat(originalName) === 'image')) {
      bindTelegramPhotoTask(ops, task.id, requireCurrentTelegramPhoto(deps, body.telegramChatId, body.clientMessageId));
    }
    const policy = deps.settings?.getStored().approvalPolicy ?? 'ask';
    const resumed = queueParkedResume({ tasks, ops, policy }, task, run, {
      kind: 'worker_clarification', resumeNote: '已收到澄清答复。请根据用户确认的内容继续同一事项。', triggerInstruction: body.text,
    }, { ...previousInput, attachments, clarifications: [...(previousInput?.clarifications ?? []), { question: question.event.content, answer: body.text }] });
    const answerEventId = `ev-${randomUUID()}`;
    const now = new Date().toISOString();
    if (!tasks.insertTimelineEvent({
      id: answerEventId, taskId: task.id, runId: resumed.run.id, turnId: resumed.run.turnId ?? run.id,
      sourceChannel: source, externalMessageId: source === 'telegram' ? body.clientMessageId : null,
      kind: 'user_message', content: body.text, steerConsumedByRunId: null, createdAt: now,
      metadata: { replyToEventId: id, workerClarificationQuestionId: id, attachments: attachments.filter((ref) => body.attachments.some(({ id }) => id === ref.id)) },
    })) throw new HttpError(409, 'message_id_conflict', '同一消息标识已用于另一条消息。');
    tasks.updateTimelineEventMetadata(id, { workerClarification: {
      reason: question.reason, originEventId: question.originEventId, projectId: question.projectId, workspaceDigest: question.workspaceDigest,
      resolution: { account, fingerprint: request.fingerprint, answerEventId, resumedRunId: resumed.run.id },
    } });
    ops.setKv(request.key, { fingerprint: request.fingerprint });
    ops.appendAudit({ taskId: task.id, runId: run.id, entryType: 'worker_clarification_answered',
      summary: '答复已提交并登记续跑', detail: { questionId: id, answerEventId, resumedRunId: resumed.run.id } });
    alwaysOn?.suppressRunDecisionNotifications(run.id);
    return { task: resumed.task, resumedRunId: resumed.run.id, originEventId: answerEventId, run: resumed.run };
  });
  if (result.run && runManager) {
    sse.broadcast({ type: 'task_updated', taskId: result.task.id, status: 'queued' });
    sse.broadcast({ type: 'timeline_updated', taskId: result.task.id, eventId: id });
    sse.broadcast({ type: 'timeline_updated', taskId: result.task.id, eventId: result.originEventId });
    void dispatchQueuedResume({ config, tasks, ops, runManager, sse }, result.run)
      .catch((error: unknown) => console.error('[pegas] Worker clarification dispatch failed.', error));
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ task: result.task, resumedRunId: result.resumedRunId, originEventId: result.originEventId, route: 'task', reply }));
}
