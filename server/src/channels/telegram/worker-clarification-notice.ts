import { createHash, randomBytes } from 'node:crypto';
import type { OutboxMessageRecord } from '@pegas/contracts';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../../storage/repositories/task-repo.js';
import { bindTelegramTaskAccount } from './account.js';
import { telegramLegacyAccountKey } from './bot.js';

const replyHint = '请直接回复这条消息。';
const receiptLabel = '澄清回执 ';
const noticeKey = (outboxId: string) => `telegram.worker_notice.${outboxId}`;
const renderNotice = (summary: string, outboxId: string, secret: string) => `${summary}\n${replyHint}\n${receiptLabel}${outboxId}.${secret}`;
const noticeDigest = (text: string) => createHash('sha256').update(text.replace(/\r\n/gu, '\n')).digest('hex');

interface PreparedNotice {
  account: string;
  questionId: string;
  secret: string;
  digest: string;
}

export function telegramMessageMatchesAccount(
  externalId: string | null | undefined, owner: string, account: string, allowLegacy: boolean,
): boolean {
  if (!externalId) return false;
  const [channel, chatId, identity, messageId, extra] = externalId.split(':');
  if (channel !== 'tg' || chatId !== owner || extra !== undefined) return false;
  if (messageId === undefined) return allowLegacy && /^[1-9][0-9]*$/u.test(identity ?? '');
  return identity === account && /^[1-9][0-9]*$/u.test(messageId);
}

export function prepareTelegramWorkerNotice(
  ops: OpsRepository, tasks: TaskRepository, message: OutboxMessageRecord, account: string, owner: string,
): string | undefined {
  const { timelineEventId: questionId, taskId, runId } = message;
  if (!questionId || !taskId || !runId || !tasks.getCurrentParkedRun(tasks.getTask(taskId), runId, 'clarifying')) return;
  if (!canSendTelegramWorkerQuestion(ops, tasks, taskId, runId, owner, account)) return;

  // Persist the binding before asking Telegram to send. Retries use the same receipt.
  const key = noticeKey(message.id);
  const notice = ops.inTransaction(() => {
    const existing = ops.getKv<PreparedNotice>(key);
    if (existing) return existing;
    const secret = randomBytes(16).toString('base64url');
    const binding: PreparedNotice = {
      account, questionId, secret, digest: noticeDigest(renderNotice(message.summaryText, message.id, secret)),
    };
    bindTelegramTaskAccount(ops, taskId, account);
    ops.setKv(key, binding);
    return binding;
  });
  if (notice.account !== account || notice.questionId !== questionId) return;
  return renderNotice(message.summaryText, message.id, notice.secret);
}

export function canSendTelegramWorkerQuestion(
  ops: OpsRepository, tasks: TaskRepository, taskId: string, runId: string, owner: string, account: string,
): boolean {
  const allowLegacy = ops.getKv(telegramLegacyAccountKey) === account;
  const taskOrigin = tasks.findTaskOriginMessage(taskId);
  const runOrigin = tasks.findRunOrigin(runId);
  return [taskOrigin, runOrigin].every(origin => origin?.sourceChannel !== 'telegram' || telegramMessageMatchesAccount(
    tasks.getTimelineEventById(origin.id)?.externalMessageId, owner, account, allowLegacy,
  ));
}

export function readTelegramWorkerNotice(ops: OpsRepository, receipt: string, account: string, originalText?: string): string | undefined {
  const match = /^(out-[a-f0-9]{8})\.([A-Za-z0-9_-]{22})$/u.exec(receipt);
  if (!match) return;
  const notice = ops.getKv<PreparedNotice>(noticeKey(match[1]!));
  if (notice?.account !== account || notice.secret !== match[2]) return;
  if (originalText !== undefined && notice.digest !== noticeDigest(originalText)) return;
  return notice.questionId;
}

export function telegramWorkerNoticeText(text: string | undefined): { receipt?: string } | undefined {
  if (!text) return;
  const footer = text.trimEnd().split('\n').slice(-2);
  const [first, last] = footer;
  if (last?.startsWith(receiptLabel) && first === replyHint) return { receipt: last.slice(receiptLabel.length) };
  if (last === replyHint || (first === replyHint && last === undefined)) return {};
}
