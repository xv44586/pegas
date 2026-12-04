import type { PegasConfig } from '../../config.js';
import type { EmergencyStop } from '../../domain/emergency-stop.js';
import type { AlwaysOnRepository } from '../../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../../storage/repositories/task-repo.js';
import { formatTelegramApproval, telegramApprovalReviewKey, type TelegramApprovalReview } from './approval-notice.js';
import { readTelegramRoutingResult, type TelegramBotChannel, type TelegramUpdate } from './bot.js';

export const scopedTelegramMessage = (chatId: string | number, messageId: number) => `tg:${chatId}:${messageId}`;

function parseChoice(text: string) {
  if (/^(?:新建(?:事项)?|new)$/iu.test(text)) return { action: 'create_task' as const };
  const target = /^(?:继续|continue)\s+#?(task-[a-z0-9-]+)$/iu.exec(text);
  return target?.[1] ? { action: 'continue_task' as const, taskId: target[1] } : null;
}

export async function routeTelegramUpdate(
  deps: { config: PegasConfig; tasks: TaskRepository; alwaysOn: AlwaysOnRepository; ops: OpsRepository; ingressToken: string;
    emergencyStop?: EmergencyStop; telegramOwnerId?: number },
  bot: Pick<TelegramBotChannel, 'sendText'>, update: TelegramUpdate,
): Promise<void> {
  const { config, tasks, alwaysOn, ops, ingressToken } = deps;
  const message = update.message;
  const text = message?.text?.trim() ?? message?.caption?.trim();
  if (!text || !message) return;
  const candidate = Boolean(config.piRpcBinary);
  if (candidate && (message.chat.type !== 'private' || message.from?.id !== message.chat.id)) return;
  if (candidate && text === '/stop' && deps.emergencyStop) {
    if (message.chat.id !== deps.telegramOwnerId) return;
    const identity = scopedTelegramMessage(message.chat.id, message.message_id);
    const state = deps.emergencyStop.stop(JSON.stringify([`telegram:${message.chat.id}`, identity]));
    await bot.sendText(state.message, { urgent: true });
    return;
  }
  if (deps.emergencyStop?.paused && !['/tasks', '/waiting'].includes(text)) {
    await bot.sendText(deps.emergencyStop.status().message);
    return;
  }
  const target = message.reply_to_message?.message_id;
  const external = (id: number) => candidate ? scopedTelegramMessage(message.chat.id, id) : String(id);
  const replyRef = target === undefined ? undefined : tasks.findTimelineEventByExternalMessage('telegram', external(target));
  const replyEvent = replyRef ? tasks.getTimelineEventById(replyRef.id) : null;
  const promptId = candidate && replyEvent?.kind === 'assistant_reply' && replyEvent.metadata.routingClarification ? replyEvent.id : null;
  const redirectId = candidate && replyEvent?.kind === 'assistant_reply' && replyEvent.metadata.approvalRedirect ? replyEvent.id : null;
  const review = candidate && target !== undefined ? ops.getKv<TelegramApprovalReview>(telegramApprovalReviewKey(external(target))) : null;
  const approval = review ?? (candidate && target !== undefined ? alwaysOn.findApprovalNotification(external(target)) : null);
  const workerPromptId = candidate && target !== undefined ? alwaysOn.findWorkerClarificationNotification(external(target)) : null;
  const choice = promptId ? parseChoice(text) : null;
  const sendKey = candidate ? `telegram.routing.sent.${external(message.message_id)}` : null;
  if (sendKey && ops.getKv<number>(sendKey)) return;
  const acknowledge = async (reply: string) => {
    const sent = await bot.sendText(reply);
    if (sendKey) ops.setKv(sendKey, sent);
  };
  if (promptId && !choice) {
    return acknowledge('请回复「新建」，或回复「继续 #事项ID」。');
  }
  const redirects = candidate && !workerPromptId && /^(?:确认改方向|放弃这次申请并按新指令继续)$/u.test(text);
  const approves = candidate && !workerPromptId && /^(?:批准|同意审批)$/u.test(text);
  if ((approves || (candidate && !workerPromptId && text === '查看修改')) && approval?.approvalId?.startsWith('budget:')) {
    const task = tasks.getTask(approval.taskId);
    if (task?.activeRunId === approval.runId && task.status === 'waiting_continue') {
      return acknowledge('此事项在等待预算决定。请在桌面选择缩小范围、追加步数或接受部分结果。');
    }
  }
  if (candidate && !workerPromptId && text === '查看修改') {
    if (!approval) return acknowledge('请回复原审批消息，查看对应的修改。');
    const task = tasks.getTask(approval.taskId);
    if (task?.activeRunId !== approval.runId || task.status !== 'waiting_approval') {
      return acknowledge('这项审批已经处理。请查看事项当前状态。');
    }
    const preview = formatTelegramApproval(ops, approval.approvalId);
    const sent = await bot.sendText(preview.text);
    ops.inTransaction(() => {
      if (preview.review) ops.setKv(telegramApprovalReviewKey(external(sent)), preview.review);
      if (sendKey) ops.setKv(sendKey, sent);
    });
    return;
  }
  if ((redirects || (candidate && !workerPromptId && text === '确认')) && !redirectId) return acknowledge('请回复改方向确认卡，输入「确认改方向」。');
  if (redirectId && !redirects) return acknowledge('要改方向，请回复这条确认卡，输入「确认改方向」。');
  if (approves && !approval) return acknowledge('请回复原审批消息，或在桌面打开当前审批。');
  const digest = review?.digest;
  if (approves && (!approval?.approvalId || !digest)) {
    const task = approval && tasks.getTask(approval.taskId);
    return acknowledge(task?.activeRunId !== approval?.runId || task?.status !== 'waiting_approval'
      ? '这项审批已经处理。请查看事项当前状态。' : '请先回复「查看修改」，核对后再批准。');
  }
  const replyToTaskId = approval?.taskId ?? replyRef?.taskId ?? (target === undefined ? null : alwaysOn.findTaskIdByExternalMessage(external(target)));
  const localHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const path = workerPromptId ? `/v1/messages/worker-clarifications/${encodeURIComponent(workerPromptId)}/resolve`
    : approves && approval?.approvalId ? `/v1/approvals/${encodeURIComponent(approval.approvalId)}/resolve`
    : redirectId ? `/v1/messages/approval-redirects/${encodeURIComponent(redirectId)}/resolve`
      : promptId ? `/v1/messages/clarifications/${encodeURIComponent(promptId)}/resolve` : '/v1/messages';
  const source = { sourceChannel: 'telegram', telegramChatId: String(message.chat.id), externalMessageId: external(message.message_id) };
  const response = await fetch(`http://${localHost}:${config.port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json', 'x-pegas-telegram-ingress': ingressToken },
    body: JSON.stringify(workerPromptId ? { sourceChannel: 'telegram', telegramChatId: source.telegramChatId,
      clientMessageId: source.externalMessageId, replyToExternalMessageId: external(target!), text }
      : approves ? { sourceChannel: 'telegram', decision: 'approved', expectedPayloadDigest: digest }
      : redirectId ? { sourceChannel: 'telegram', telegramChatId: String(message.chat.id) }
        : promptId ? { ...source, clientMessageId: external(message.message_id), choice }
          : { ...source, text, mode: 'auto', dedupeKey: `tg:${update.update_id}`, replyToTaskId, expectedRunId: approval?.runId }),
  });
  if (approves && response.ok) {
    await response.json();
    return acknowledge('已批准这次修改，Pegas 将继续处理。');
  }
  const result = await readTelegramRoutingResult(response);
  const previousReply = result.replyEventId && tasks.getTimelineEventById(result.replyEventId);
  if (candidate && previousReply && previousReply.externalMessageId) return;
  const clarify = result.clarificationId ? '\n请回复这条消息，输入「新建」或「继续 #事项ID」。'
    : result.approvalRedirectId ? '\n如需放弃原申请，请回复「确认改方向」。' : '';
  const reply = result.reply ?? (result.task ? `已派发到事项「${result.task.title}」（${result.task.id}）。` : '消息已处理。');
  const sentMessageId = await bot.sendText(reply + clarify);
  ops.inTransaction(() => {
    if (result.replyEventId) tasks.updateTimelineExternalMessage(result.replyEventId, external(sentMessageId));
    if (result.task?.id) alwaysOn.recordSentExternalReply(result.task.id, external(sentMessageId), reply);
    if (sendKey) ops.setKv(sendKey, sentMessageId);
  });
}
