import type { PegasConfig } from '../../config.js';
import type { SseHub } from '../../api/sse-hub.js';
import { stopFromMessage, telegramStopRequest } from '../../api/routes-v3-stop.js';
import type { EmergencyStop } from '../../domain/emergency-stop.js';
import type { AlwaysOnRepository } from '../../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';
import { HttpError } from '../../domain/errors.js';
import { isRetiredTeamCommand, retiredTeamCommandMessage } from '@pegas/contracts';
import { parseStage0Command } from '../../domain/router.js';
import { taskReadbackScope } from '../../domain/task-transition.js';
import type { TaskRepository } from '../../storage/repositories/task-repo.js';
import { formatTelegramApproval, telegramApprovalSubject, telegramApprovalReviewKey, type TelegramApprovalReview } from './approval-notice.js';
import { readTelegramRoutingResult, type TelegramBotChannel, type TelegramUpdate } from './bot.js';
import { scopedTelegramMessage, telegramApiRequest, type TelegramApprovalButtons } from './approval-buttons.js';
import { readTelegramWorkerNotice, telegramWorkerNoticeText } from './worker-clarification-notice.js';

export { scopedTelegramMessage } from './approval-buttons.js';

function parseChoice(text: string, readOnly: boolean) {
  if (!readOnly && /^(?:新建(?:事项)?|new)$/iu.test(text)) return { action: 'create_task' as const };
  const choice = readOnly ? text.replace(/^查询(?=\s)/u, '继续') : text;
  const target = /^(?:继续|continue)\s+#?(task-[a-z0-9-]+)$/iu.exec(choice);
  return target?.[1] ? { action: 'continue_task' as const, taskId: target[1] } : null;
}

const isReadbackClarification = (metadata?: Record<string, unknown>) =>
  Boolean((metadata?.routingClarification as { readbackScope?: string } | undefined)?.readbackScope);
const clarificationHint = (readOnly: boolean) => readOnly ? '请回复原消息并输入「查询 #事项ID」。'
  : '请回复原消息并输入「新建」或「继续 #事项ID」。';

export async function routeTelegramUpdate(
  deps: { config: PegasConfig; tasks: TaskRepository; alwaysOn: AlwaysOnRepository; ops: OpsRepository; ingressToken: string;
    emergencyStop?: EmergencyStop; sse?: SseHub; telegramOwnerId?: number; approvalButtons?: TelegramApprovalButtons;
    isCurrentTelegram?: () => boolean; canReadImages?: () => boolean },
  bot: Pick<TelegramBotChannel, 'sendText'> & Partial<Pick<TelegramBotChannel, 'account' | 'receivePhoto'>>, update: TelegramUpdate,
): Promise<void> {
  const { config, tasks, alwaysOn, ops, approvalButtons } = deps;
  if (update.callback_query && config.piRpcBinary) return approvalButtons?.handle(update.callback_query);
  const message = update.message;
  if (!message) return;
  const candidate = Boolean(config.piRpcBinary);
  if (candidate && deps.isCurrentTelegram?.() === false) return;
  const photo = candidate && Array.isArray(message.photo) && message.photo.length ? message.photo : null;
  const caption = message.text?.trim() ?? message.caption?.trim();
  if (!caption && !photo) return;
  if (candidate && (message.chat.type !== 'private' || message.from?.id !== message.chat.id
      || (deps.telegramOwnerId !== undefined && message.chat.id !== deps.telegramOwnerId))) return;
  const account = approvalButtons?.account ?? bot.account;
  const isPhotoAuthorized = () => Boolean(account && deps.telegramOwnerId === message.chat.id && deps.isCurrentTelegram?.());
  if (photo && (!Number.isSafeInteger(message.message_id) || message.message_id <= 0 || !isPhotoAuthorized() || !bot.receivePhoto)) return;
  const text = caption || '请查看我发送的图片，提取其中的关键信息。';
  const retiredTeam = isRetiredTeamCommand(text);
  const command = candidate && !photo ? parseStage0Command(text) : undefined;
  const external = (id: number) => candidate ? scopedTelegramMessage(message.chat.id, id, account) : String(id);
  const legacyMessage = scopedTelegramMessage(message.chat.id, message.message_id);
  const legacyKey = `telegram.routing.sent.${legacyMessage}`;
  const knownLegacy = !photo && approvalButtons?.letsOwnerReplyToLegacy
    && (ops.getKv(legacyKey) || tasks.findTimelineEventByExternalMessage('telegram', legacyMessage));
  const incomingId = knownLegacy ? legacyMessage : external(message.message_id);
  const sendKey = candidate ? `telegram.routing.sent.${incomingId}` : null;
  if (sendKey && ops.getKv<number>(sendKey)) return;
  const source = { sourceChannel: 'telegram', telegramChatId: String(message.chat.id), externalMessageId: incomingId };
  const sendResult = async (result: Awaited<ReturnType<typeof readTelegramRoutingResult>>, urgent = false, suffix = '') => {
    const previousReply = result.replyEventId ? tasks.getTimelineEventById(result.replyEventId) : null;
    if (candidate && previousReply && previousReply.externalMessageId) return;
    const clarify = result.clarificationId ? '\n' + clarificationHint(isReadbackClarification(previousReply?.metadata))
      : result.approvalRedirectId ? '\n如需放弃原申请，请回复「确认改方向」。' : '';
    const status = result.steerApplied ? '本轮已应用插话'
      : result.steerAccepted ? '本轮已接收插话' : result.queued ? '指令已排队' : null;
    const target = result.task && `「${result.task.title}」（${result.task.id}）`;
    const reply = result.reply ?? (target ? status ? `${target}${status}。` : `已派发到事项${target}。` : '消息已处理。');
    const text = reply + clarify + suffix;
    const sentMessageId = urgent ? await bot.sendText(text, { urgent: true }) : await bot.sendText(text);
    ops.inTransaction(() => {
      if (result.replyEventId) tasks.updateTimelineExternalMessage(result.replyEventId, external(sentMessageId));
      if (result.task?.id) alwaysOn.recordSentExternalReply(result.task.id, external(sentMessageId), reply, candidate ? result.task.activeRunId : undefined);
      if (sendKey) ops.setKv(sendKey, sentMessageId);
    });
  };
  if (retiredTeam && !candidate) return sendResult({ route: 'chat', reply: retiredTeamCommandMessage });
  if (command?.command === 'stop_all') {
    if (message.chat.id !== deps.telegramOwnerId) return;
    const account = `telegram:${message.chat.id}`;
    const result = stopFromMessage({ ...deps, tx: { run: (write) => ops.inTransaction(write) } },
      { source: 'telegram', account, identity: incomingId, externalMessageId: incomingId, request: telegramStopRequest(account, incomingId) });
    const current = deps.emergencyStop?.status().message;
    const reply = current && current !== result.body.reply ? `这条急停指令已处理。${current}` : result.body.reply;
    return sendResult({ ...result.body, reply }, true);
  }
  if (!retiredTeam && deps.emergencyStop?.paused && command?.command !== 'list_tasks' && command?.command !== 'list_waiting') {
    await bot.sendText(deps.emergencyStop.status().message);
    return;
  }
  if (command) {
    const response = await telegramApiRequest(deps, '/v1/messages', { ...source, text, mode: 'auto', dedupeKey: `tg:${update.update_id}` });
    if (deps.isCurrentTelegram?.() === false) { await response.body?.cancel(); return; }
    return sendResult(await readTelegramRoutingResult(response));
  }
  const target = message.reply_to_message?.message_id;
  const replies = target === undefined ? [] : [external(target)];
  if (target !== undefined && approvalButtons?.letsOwnerReplyToLegacy) replies.push(scopedTelegramMessage(message.chat.id, target));
  const findReply = <T>(find: (id: string) => T | null | undefined) => {
    for (const id of replies) {
      const value = find(id);
      if (value) return { id, value };
    }
  };
  const replyRef = findReply(id => tasks.findTimelineEventByExternalMessage('telegram', id))?.value;
  const replyEvent = replyRef ? tasks.getTimelineEventById(replyRef.id) : null;
  const promptId = !retiredTeam && candidate && replyEvent?.kind === 'assistant_reply' && replyEvent.metadata.routingClarification ? replyEvent.id : null;
  const redirectId = !retiredTeam && candidate && replyEvent?.kind === 'assistant_reply' && replyEvent.metadata.approvalRedirect ? replyEvent.id : null;
  const reviewRef = candidate ? findReply(id => ops.getKv<TelegramApprovalReview>(telegramApprovalReviewKey(id))) : undefined;
  const review = reviewRef?.value;
  const approval = review ?? (candidate ? findReply(id => alwaysOn.findApprovalNotification(id))?.value : undefined);
  const original = message.reply_to_message;
  const workerNotice = candidate ? telegramWorkerNoticeText(original?.text) : undefined;
  const receipt = workerNotice?.receipt;
  const recovered = receipt && account && original?.text && original.from?.is_bot === true && original.chat?.id === message.chat.id
    ? readTelegramWorkerNotice(ops, receipt, account, original.text) : undefined;
  const workerPrompt = candidate ? findReply(id => alwaysOn.findWorkerClarificationNotification(id))
    ?? (recovered && target !== undefined ? { id: external(target), value: recovered } : undefined) : undefined;
  const workerPromptId = workerPrompt?.value;
  const readOnlyPrompt = isReadbackClarification(replyEvent?.metadata);
  const choice = promptId ? parseChoice(text, readOnlyPrompt) : null;
  const acknowledge = async (reply: string) => {
    const sent = await bot.sendText(reply);
    if (sendKey) ops.setKv(sendKey, sent);
  };
  if (!retiredTeam && workerNotice && !workerPrompt) return acknowledge('无法核对这条澄清通知。请在桌面打开原事项答复。');
  if (promptId && (photo || !choice)) {
    return acknowledge(clarificationHint(readOnlyPrompt));
  }
  const redirects = candidate && !photo && !workerPromptId && /^(?:确认改方向|放弃这次申请并按新指令继续)$/u.test(text);
  const approves = candidate && !photo && !workerPromptId && /^(?:批准|同意审批)$/u.test(text);
  const viewsApproval = candidate && !photo && !workerPromptId && /^(?:查看修改|查看检查|查看操作|查看提醒)$/u.test(text);
  if ((approves || viewsApproval) && approval?.approvalId?.startsWith('budget:')) {
    const task = tasks.getTask(approval.taskId);
    if (task?.activeRunId === approval.runId && task.status === 'waiting_continue') {
      return acknowledge('此事项在等待预算决定。请在桌面选择缩小范围、追加步数或接受部分结果。');
    }
  }
  if (viewsApproval) {
    if (!approval) return acknowledge('请回复原审批消息，查看对应的申请。');
    const task = tasks.getTask(approval.taskId);
    if (task?.activeRunId !== approval.runId || task.status !== 'waiting_approval') {
      return acknowledge('这项审批已经处理。请查看事项当前状态。');
    }
    const preview = formatTelegramApproval(ops, approval.approvalId, account);
    if (preview.review && approvalButtons) {
      const sent = await approvalButtons.sendReview(preview.text, preview.review);
      if (!sent) return acknowledge('请在桌面查看当前审批。');
      if (sendKey) ops.setKv(sendKey, sent);
      return;
    }
    const sent = await bot.sendText(preview.text, { disableLinkPreview: true });
    ops.inTransaction(() => {
      if (preview.review) ops.setKv(telegramApprovalReviewKey(external(sent)), preview.review);
      if (sendKey) ops.setKv(sendKey, sent);
    });
    return;
  }
  if ((redirects || (candidate && !photo && !workerPromptId && text === '确认')) && !redirectId) return acknowledge('请回复改方向确认卡，输入「确认改方向」。');
  if (redirectId && !redirects) return acknowledge('要改方向，请回复这条确认卡，输入「确认改方向」。');
  if (approves && !approval) return acknowledge('请回复原审批消息，或在桌面打开当前审批。');
  const digest = target !== undefined && reviewRef?.id === external(target) ? review?.digest : undefined;
  if (approves && (!approval?.approvalId || !digest)) {
    const task = approval && tasks.getTask(approval.taskId);
    return acknowledge(task?.activeRunId !== approval?.runId || task?.status !== 'waiting_approval'
      ? '这项审批已经处理。请查看事项当前状态。' : `请先回复「查看${telegramApprovalSubject(approval?.approvalId)}」，核对后再批准。`);
  }
  const notice = findReply(id => alwaysOn.findTaskReplyByExternalMessage(id))?.value;
  const replyToTaskId = approval?.taskId ?? replyRef?.taskId ?? notice?.taskId ?? null;
  const boundRunId = candidate
    ? approval?.runId ?? replyEvent?.runId ?? (notice?.taskId === replyToTaskId ? notice?.runId : undefined)
    : undefined;
  const targetTitle = boundRunId && replyToTaskId ? tasks.getTask(replyToTaskId)?.title : undefined;
  const readback = !photo && targetTitle && taskReadbackScope(text, [targetTitle]);
  const expectedRunId = readback ? undefined : boundRunId ?? undefined;
  const path = workerPromptId ? `/v1/messages/worker-clarifications/${encodeURIComponent(workerPromptId)}/resolve`
    : approves && approval?.approvalId ? `/v1/approvals/${encodeURIComponent(approval.approvalId)}/resolve`
    : redirectId ? `/v1/messages/approval-redirects/${encodeURIComponent(redirectId)}/resolve`
      : promptId ? `/v1/messages/clarifications/${encodeURIComponent(promptId)}/resolve` : '/v1/messages';
  const attachments = [];
  if (photo && bot.receivePhoto) {
    try {
      const attachment = await bot.receivePhoto(photo, message.message_id, isPhotoAuthorized, { cachedOnly: retiredTeam });
      if (!attachment) return sendResult({ route: 'chat', reply: retiredTeamCommandMessage });
      attachments.push(attachment);
    } catch (error) {
      if (!isPhotoAuthorized()) return;
      if (retiredTeam && error instanceof HttpError && error.code === 'message_id_conflict') {
        await bot.sendText(error.message);
        return;
      }
      if (error instanceof HttpError) return acknowledge(error.message);
      throw error;
    }
    if (!isPhotoAuthorized()) return;
  }
  const response = await telegramApiRequest(deps, path, workerPromptId ? { sourceChannel: 'telegram', telegramChatId: source.telegramChatId,
      clientMessageId: source.externalMessageId, replyToExternalMessageId: workerPrompt?.id,
      telegramNoticeReceipt: recovered === workerPromptId ? receipt : undefined,
      text: caption || '请用我发送的图片作为答复。', attachments }
      : approves ? { sourceChannel: 'telegram', decision: 'approved', expectedPayloadDigest: digest, telegramApprovalAccount: approvalButtons?.account }
      : redirectId ? { sourceChannel: 'telegram', telegramChatId: String(message.chat.id) }
        : promptId ? { ...source, clientMessageId: incomingId, choice }
          : { ...source, text, attachments, mode: 'auto', dedupeKey: `tg:${update.update_id}`, replyToTaskId, expectedRunId });
  if ((candidate && deps.isCurrentTelegram?.() === false) || (photo && (response.status === 403 || !isPhotoAuthorized()))) {
    await response.body?.cancel();
    return;
  }
  if (approves && response.ok) {
    await response.json();
    return acknowledge(`已批准这次${telegramApprovalSubject(approval?.approvalId)}，Pegas 将继续处理。`);
  }
  const result = await readTelegramRoutingResult(response);
  // A changed fingerprint must not mark the original accepted update as delivered.
  if (retiredTeam && response.status === 409 && result.reply) {
    await bot.sendText(result.reply);
    return;
  }
  const imageStatus = response.status !== 410 && photo && deps.canReadImages?.() === false
    ? '\n图片已保存。请在桌面为当前模型启用读图，再重试事项。' : '';
  return sendResult(result, false, imageStatus);
}
