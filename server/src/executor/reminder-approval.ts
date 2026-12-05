import { randomUUID } from 'node:crypto';
import { ReminderApprovalPrefix, ReminderDraftSchema, ReminderScheduleKind, type ReminderProposal, type Task } from '@pegas/contracts';
import { hasApprovalBidiControls, verifyApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import type { StoredTelegramSettings } from '../domain/settings-service.js';
import { telegramAccount } from '../channels/telegram/account.js';
import type { ApprovalRecord, OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { recordWorkerApproval } from './run-approval.js';

const masker = new PrivacyMasker();
export const isReminderApproval = (id: string) => id.startsWith(ReminderApprovalPrefix);
export const reminderTicketKey = (runId: string) => `approval.reminder_ticket.${runId}`;

export interface ReminderTicket {
  state: 'ready' | 'applied';
  approvalId: string;
  projectId: string | null;
  telegramAccount: string | null;
  noticeTelegramAccount: string | null;
}

function requireFuture(at: string) {
  if (!Number.isFinite(Date.parse(at)) || Date.parse(at) <= Date.now()) {
    throw new HttpError(409, 'reminder_time_elapsed', '提醒时间已过。请调整时间后重新申请。');
  }
}

function reminderRecipient(deps: Parameters<typeof recordWorkerApproval>[0], taskId: string,
  channel: ReminderProposal['channel'], telegram?: StoredTelegramSettings,
) {
  const ownerId = Number(telegram?.allowedUserId);
  if (!telegram?.enabled || !telegram.botToken || !Number.isSafeInteger(ownerId) || ownerId <= 0) return;
  const account = telegramAccount(telegram.botToken, ownerId);
  const origin = deps.tasks.findTaskOriginMessage(taskId);
  if (origin?.sourceChannel === 'telegram') {
    const identity = deps.tasks.getTimelineEventById(origin.id)?.externalMessageId ?? '';
    if (!identity.startsWith(`tg:${ownerId}:${account}:`)) return;
  } else if (channel !== 'telegram') return;
  return { account, ownerId: String(ownerId) };
}

export function parkReminder(deps: Parameters<typeof recordWorkerApproval>[0], task: Task, runId: string,
  proposal: ReminderProposal, stop: () => void, telegram?: StoredTelegramSettings,
): void {
  const { text, channel } = proposal;
  const at = 'at' in proposal ? proposal.at : new Date(Date.now() + proposal.delaySeconds * 1000).toISOString();
  requireFuture(at);
  if (hasApprovalBidiControls(text) || /[\x00-\x08\x0b-\x1f\x7f]/u.test(text)) {
    throw new HttpError(400, 'invalid_reminder_text', '提醒正文包含不可显示的字符。');
  }
  const recipient = reminderRecipient(deps, task.id, channel, telegram);
  if (channel === 'telegram' && !recipient) {
    throw new HttpError(409, 'reminder_telegram_unavailable', '无法核对 Telegram 私聊，请改用收件箱或在当前私聊新建提醒。');
  }
  const draft = { at, text: masker.mask(text), channel, recipient };
  recordWorkerApproval(deps, task, runId, {
    type: 'approval_needed', approvalId: ReminderApprovalPrefix + randomUUID(), actionKind: 'system_change',
    summary: '定时提醒待批准', payloadPreview: JSON.stringify(draft),
  }, [], { afterCommit: stop, noticeTarget: recipient ? 'all' : 'web', noticeTelegramAccount: recipient?.account });
}

function readDraft(ops: OpsRepository, approval: ApprovalRecord) {
  if (!verifyApprovalLock(ops, approval).ok) throw new HttpError(409, 'approval_payload_drift', '提醒参数已变化。');
  let value: unknown;
  try { value = JSON.parse(approval.payloadPreview); }
  catch { throw new HttpError(409, 'invalid_reminder_draft', '原提醒参数已无法核对。'); }
  const draft = ReminderDraftSchema.safeParse(value);
  if (!draft.success) throw new HttpError(409, 'invalid_reminder_draft', '原提醒参数已无法核对。');
  return draft.data;
}

export function canReviewReminder(ops: OpsRepository, approval: ApprovalRecord, account: unknown) {
  try { return typeof account === 'string' && readDraft(ops, approval).recipient?.account === account; }
  catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return false;
  }
}

export function bindReminderTicket(ops: OpsRepository, approval: ApprovalRecord, task: Task, runId: string,
  telegramAccount: string | null,
): void {
  const draft = readDraft(ops, approval);
  requireFuture(draft.at);
  if (draft.channel === 'telegram' && draft.recipient.account !== telegramAccount) {
    throw new HttpError(409, 'reminder_telegram_account_changed', 'Telegram 私聊已变化，请重新申请或改为收件箱提醒。');
  }
  ops.setKv(reminderTicketKey(runId), { state: 'ready', approvalId: approval.id, projectId: task.projectId,
    telegramAccount: draft.channel === 'telegram' ? draft.recipient.account : null,
    noticeTelegramAccount: draft.recipient?.account ?? null } satisfies ReminderTicket);
}

export function applyReminderTicket(ops: OpsRepository, tasks: TaskRepository, task: Task, runId: string, mayWrite: () => boolean) {
  return ops.inTransaction(() => {
    const key = reminderTicketKey(runId);
    const ticket = ops.getKv<ReminderTicket>(key);
    if (!ticket) return;
    const approved = ops.getApproval(ticket.approvalId);
    const current = tasks.getTask(task.id);
    const run = tasks.getRun(runId);
    if (approved?.status !== 'approved' || approved.consumedByRunId !== runId || approved.taskId !== task.id ||
        current?.activeRunId !== runId || current.status !== 'running' || current.projectId !== ticket.projectId ||
        run?.status !== 'running' || run.taskId !== task.id || run.parentRunId !== approved.runId) {
      throw new HttpError(409, 'reminder_ticket_invalid', '提醒票据与当前事项或轮次不匹配。');
    }
    const draft = readDraft(ops, approved);
    const plannedAt = new Date(draft.at).toISOString();
    if (ticket.state === 'ready') {
      if (!mayWrite()) throw new HttpError(403, 'reminder_write_unavailable', '当前权限或运行状态不允许保存提醒。');
      const schedule = ops.createSchedule({ id: ticket.approvalId, taskId: task.id, projectId: task.projectId,
        kind: ReminderScheduleKind, title: draft.text, cronOrRunAt: plannedAt, nextRunAt: plannedAt, dispatchMode: 'auto',
        payload: { runId, reminderTelegramAccount: ticket.telegramAccount },
      });
      ops.setKv(key, { ...ticket, state: 'applied' });
      ops.appendAudit({ taskId: task.id, runId, entryType: 'reminder_scheduled', summary: '提醒已保存',
        detail: { scheduleId: schedule.id, fireAt: plannedAt, channel: draft.channel } });
    }
    return `Pegas 已核对批准并保存提醒。提醒已保存，时间为 ${draft.at}，渠道为 ${draft.channel === 'telegram' ? '收件箱和已绑定 Telegram' : '收件箱'}。请向用户确认，无需再次申请同一提醒。`;
  });
}
