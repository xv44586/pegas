import type { PegasConfig } from '../../config.js';
import type { AlwaysOnRepository } from '../../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../../storage/repositories/task-repo.js';
import { readTelegramRoutingResult, type TelegramBotChannel, type TelegramUpdate } from './bot.js';

export const scopedTelegramMessage = (chatId: string | number, messageId: number) => `tg:${chatId}:${messageId}`;

function parseChoice(text: string) {
  if (/^(?:新建(?:事项)?|new)$/iu.test(text)) return { action: 'create_task' as const };
  const target = /^(?:继续|continue)\s+#?(task-[a-z0-9-]+)$/iu.exec(text);
  return target?.[1] ? { action: 'continue_task' as const, taskId: target[1] } : null;
}

export async function routeTelegramUpdate(
  deps: { config: PegasConfig; tasks: TaskRepository; alwaysOn: AlwaysOnRepository; ops: OpsRepository; ingressToken: string },
  bot: Pick<TelegramBotChannel, 'sendText'>, update: TelegramUpdate,
): Promise<void> {
  const { config, tasks, alwaysOn, ops, ingressToken } = deps;
  const message = update.message;
  const text = message?.text?.trim() ?? message?.caption?.trim();
  if (!text || !message) return;
  const candidate = Boolean(config.piRpcBinary);
  if (candidate && (message.chat.type !== 'private' || message.from?.id !== message.chat.id)) return;
  const target = message.reply_to_message?.message_id;
  const external = (id: number) => candidate ? scopedTelegramMessage(message.chat.id, id) : String(id);
  const replyRef = target === undefined ? undefined : tasks.findTimelineEventByExternalMessage('telegram', external(target));
  const replyEvent = replyRef ? tasks.getTimelineEventById(replyRef.id) : null;
  const promptId = candidate && replyEvent?.kind === 'assistant_reply' && replyEvent.metadata.routingClarification ? replyEvent.id : null;
  const choice = promptId ? parseChoice(text) : null;
  const sendKey = candidate ? `telegram.routing.sent.${external(message.message_id)}` : null;
  if (sendKey && ops.getKv<number>(sendKey)) return;
  if (promptId && !choice) {
    const sent = await bot.sendText('请回复「新建」，或回复「继续 #事项ID」。');
    if (sendKey) ops.setKv(sendKey, sent);
    return;
  }
  const replyToTaskId = replyRef?.taskId ?? (target === undefined ? null : alwaysOn.findTaskIdByExternalMessage(external(target)));
  const localHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const path = promptId ? `/v1/messages/clarifications/${encodeURIComponent(promptId)}/resolve` : '/v1/messages';
  const source = { sourceChannel: 'telegram', telegramChatId: String(message.chat.id), externalMessageId: external(message.message_id) };
  const response = await fetch(`http://${localHost}:${config.port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json', 'x-pegas-telegram-ingress': ingressToken },
    body: JSON.stringify(promptId ? { ...source, clientMessageId: external(message.message_id), choice }
      : { ...source, text, mode: 'auto', dedupeKey: `tg:${update.update_id}`, replyToTaskId }),
  });
  const result = await readTelegramRoutingResult(response);
  const previousReply = result.replyEventId && tasks.getTimelineEventById(result.replyEventId);
  if (candidate && previousReply && previousReply.externalMessageId) return;
  const clarify = result.clarificationId ? '\n请回复这条消息，输入「新建」或「继续 #事项ID」。' : '';
  const reply = result.reply ?? (result.task ? `已派发到事项「${result.task.title}」（${result.task.id}）。` : '消息已处理。');
  const sentMessageId = await bot.sendText(reply + clarify);
  ops.inTransaction(() => {
    if (result.replyEventId) tasks.updateTimelineExternalMessage(result.replyEventId, external(sentMessageId));
    if (result.task?.id) alwaysOn.recordSentExternalReply(result.task.id, external(sentMessageId), reply);
    if (sendKey) ops.setKv(sendKey, sentMessageId);
  });
}
