import { randomUUID } from 'node:crypto';
import { restrictWorkspacePolicy } from '../domain/workspace-policy.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DeliveryIntentSchema, RoutingClarificationChoiceSchema } from '@pegas/contracts';
import { z } from 'zod';
import { HttpError } from '../domain/errors.js';
import { runV3Stage0Router } from '../domain/router.js';
import type { RouterTrace } from '../domain/router-service.js';
import { taskReadbackScope, taskReadbackScopes } from '../domain/task-transition.js';
import { attachmentFormat } from '../domain/uploaded-attachments.js';
import { readRoutingReceipt, requireCurrentTelegramPhoto, routingAccount, routingClarificationKey, routingSource, sendRoutingReceipt, type Receipt } from './routes-v3-clarification.js';
import { dispatchV3Message, type V3TaskSelection } from './routes-v3-dispatch.js';
import type { ServerDeps } from './server.js';
import { resolveUploadedAttachments, type UploadedAttachment } from './upload-and-telegram.js';

const answerSchema = z.object({
  clientMessageId: z.string().min(1),
  sourceChannel: z.enum(['web', 'telegram']).optional(),
  telegramChatId: z.string().optional(),
  externalMessageId: z.string().optional(),
  choice: RoutingClarificationChoiceSchema,
}).strict();
const promptState = z.object({ originEventId: z.string().min(1), status: z.enum(['pending', 'consumed']),
  intent: DeliveryIntentSchema.default('steer'), account: z.string().optional(), readbackScope: z.enum(taskReadbackScopes).optional() });

export async function handleRoutingAnswer(req: IncomingMessage, res: ServerResponse, deps: ServerDeps, id: string, input: unknown): Promise<void> {
  if (!deps.config.piRpcBinary || !deps.ops) throw new HttpError(404, 'not_found', '找不到路由澄清入口。');
  const parsed = answerSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, 'invalid_routing_answer', '请选择新建事项或打开一个已有事项。');
  const answer = parsed.data;
  const source = routingSource(req, deps, answer.sourceChannel);
  const account = routingAccount(source, answer.telegramChatId);
  const request = routingClarificationKey(account, answer.clientMessageId, { clarificationId: id, choice: answer.choice });
  const previous = readRoutingReceipt(deps, request);
  if (previous) { sendRoutingReceipt(res, previous); return; }

  const lookupPending = () => {
    const prompt = deps.tasks.getTimelineEventById(id);
    const state = promptState.safeParse(prompt?.metadata.routingClarification);
    if (!prompt || prompt.kind !== 'assistant_reply' || prompt.sourceChannel !== source || !state.success
      || (state.data.account ?? (source === 'web' ? 'web' : null)) !== account) {
      throw new HttpError(404, 'clarification_not_found', '找不到这条澄清。请从原来的澄清卡回复。');
    }
    if (state.data.status !== 'pending') throw new HttpError(409, 'clarification_closed', '这条澄清已经处理。请查看对应事项。');
    const origin = deps.tasks.getTimelineEventById(state.data.originEventId);
    if (!origin || origin.sourceChannel !== source || origin.kind !== 'user_message' || origin.taskId || origin.metadata.supersededByEventId) {
      throw new HttpError(409, 'clarification_closed', '原消息状态已变化。请重新打开对话。');
    }
    return { prompt, origin, state: state.data };
  };
  const { origin, state } = lookupPending();
  const rawText = typeof origin.metadata.originalText === 'string' ? origin.metadata.originalText : origin.content;
  const attachments = resolveUploadedAttachments(deps.config.inboxFilesDir, (origin.metadata.attachments ?? []) as UploadedAttachment[], deps.ops);
  const readbackScope = !attachments.length
    ? state.readbackScope ?? taskReadbackScope(rawText, deps.tasks.listTasks(20).map((task) => task.title))
    : null;
  const decide = (): V3TaskSelection => {
    if (answer.choice.action === 'continue_task') {
      return { kind: 'continue', taskId: answer.choice.taskId, expectedRunId: answer.choice.expectedRunId };
    }
    if (readbackScope) {
      throw new HttpError(409, 'readback_target_required', '进度或结果查询需要选择一个已有事项。');
    }
    const inferredProjectId = typeof origin.metadata.explicitProjectId === 'string'
      ? origin.metadata.explicitProjectId
      : runV3Stage0Router({ text: rawText }, deps.projects.listActive(), []).matchedProjectId ?? null;
    const projectId = answer.choice.projectId !== undefined ? answer.choice.projectId : inferredProjectId;
    const workspaceDir = typeof origin.metadata.workspaceDir === 'string' ? origin.metadata.workspaceDir : undefined;
    return { kind: 'create', projectId, title: rawText.trim().slice(0, 60) || '处理附件',
      goal: origin.content, upstreamTaskIds: [], workspaceDir };
  };

  const trace: RouterTrace = {
    stage: 0, systemPrompt: '', userPrompt: '', rawResponse: '', decision: null, finalAction: answer.choice.action,
  };
  const receipt = await dispatchV3Message(deps, {
    source, account, text: origin.content, rawText, attachments, intent: state.intent, trace, request, readbackScope: readbackScope ?? undefined,
    workspacePolicy: restrictWorkspacePolicy(deps.settings?.getStored().approvalPolicy ?? 'ask', origin.metadata.workspacePolicy),
  }, () => {
    const pending = lookupPending();
    const telegramPhotoAccount = source === 'telegram' && attachments.some(({ originalName }) => attachmentFormat(originalName) === 'image')
      ? requireCurrentTelegramPhoto(deps, answer.telegramChatId, answer.clientMessageId) : undefined;
    if (telegramPhotoAccount) {
      requireCurrentTelegramPhoto(deps, answer.telegramChatId, pending.origin.externalMessageId);
    }
    const answerEventId = `ev-${randomUUID()}`;
    const settle = ({ body }: Receipt) => {
      deps.tasks.updateTimelineEventMetadata(id, { routingClarification: {
        ...pending.state, status: 'consumed', answerEventId, taskId: body.task?.id,
        disposition: body.reply ?? (body.queued ? '已排队' : body.steerApplied ? '插话已应用' : body.steerAccepted ? '已接收插话' : body.deliveryState === 'dispatching' ? '正在投递' : '已处理'),
      } });
    };
    return {
      selection: decide(),
      telegramPhotoAccount,
      bound: {
        clarificationId: id,
        origin: pending.origin,
        settle,
        complete: (result) => {
          const answerText = answer.choice.action === 'create_task' ? '新建事项' : `继续「${result.body.task?.title ?? answer.choice.taskId}」`;
          if (!deps.tasks.insertTimelineEvent({
            id: answerEventId, taskId: result.body.task?.id ?? null, runId: null, sourceChannel: source,
            externalMessageId: source === 'telegram' ? answer.externalMessageId ?? null : null,
            kind: 'user_message', content: answerText, steerConsumedByRunId: null,
            metadata: { replyToEventId: id, routedTo: 'routing_answer' }, createdAt: new Date().toISOString(),
          })) throw new HttpError(409, 'message_id_conflict', '该来源的消息标识已被使用。');
          settle(result);
          return [id, answerEventId];
        },
      },
    };
  });
  sendRoutingReceipt(res, receipt);
}
