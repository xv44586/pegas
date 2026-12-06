import type { PegasConfig } from '../../config.js';
import { getApprovalLock, verifyApprovalLock } from '../../domain/approval-lock.js';
import type { EmergencyStop } from '../../domain/emergency-stop.js';
import { canReviewReminder, isReminderApproval } from '../../executor/reminder-approval.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../../storage/repositories/task-repo.js';
import { formatTelegramApproval, isTelegramReviewApproval, telegramApprovalSubject, telegramApprovalReviewKey, type TelegramApprovalReview } from './approval-notice.js';
import { telegramLegacyAccountKey, type TelegramBotChannel, type TelegramCallback, type TelegramKeyboard } from './bot.js';

export { isTelegramReviewApproval } from './approval-notice.js';

const noticeButtons = (subject: string): TelegramKeyboard => [[
  { text: `查看${subject}`, callback_data: 'apr:view' }, { text: '中止', callback_data: 'apr:no' },
]];
const reviewButtons: TelegramKeyboard = [[
  { text: '批准', callback_data: 'apr:ok' }, { text: '中止', callback_data: 'apr:no' },
]];

type Card = TelegramApprovalReview & { messageId: number; kind: 'notice' | 'review'; installed: boolean; reviewMessageId?: number };
type Bot = Pick<TelegramBotChannel, 'sendText' | 'answerCallback' | 'setKeyboard' | 'account'>;
type Dependencies = { config: PegasConfig; tasks: TaskRepository; ops: OpsRepository; ingressToken: string;
  emergencyStop?: EmergencyStop; isAuthorized: () => boolean };

export function scopedTelegramMessage(chatId: string | number, messageId: number, account?: string) {
  return account ? `tg:${chatId}:${account}:${messageId}` : `tg:${chatId}:${messageId}`;
}

export function telegramApiRequest(deps: Pick<Dependencies, 'config' | 'ingressToken'>, path: string, body: object, timeoutMs?: number) {
  const { config, ingressToken } = deps;
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  return fetch(`http://${host}:${config.port}${path}`, {
    method: 'POST', signal: timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs),
    headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json', 'x-pegas-telegram-ingress': ingressToken },
    body: JSON.stringify(body),
  });
}

export class TelegramApprovalButtons {
  readonly #openPrefix: string;
  #timer?: ReturnType<typeof setInterval>;
  #cursor = '';
  #running = false;
  #reconciling?: Promise<void>;
  readonly #sends = new Set<Promise<number>>();

  constructor(private readonly deps: Dependencies, private readonly bot: Bot, private readonly ownerId: number) {
    this.#openPrefix = `telegram.approval.open.${bot.account}.`;
  }

  get account() { return this.bot.account; }
  get busy() { return Boolean(this.#reconciling) || this.#sends.size > 0; }
  get letsOwnerReplyToLegacy() { return this.deps.ops.getKv(telegramLegacyAccountKey) === this.account; }
  externalId(messageId: number) { return scopedTelegramMessage(this.ownerId, messageId, this.account); }
  #openKey(messageId: number) { return this.#openPrefix + messageId; }
  #closedKey(messageId: number) { return `telegram.approval.closed.${this.account}.${messageId}`; }

  start() {
    if (this.#timer) return;
    this.#running = true;
    this.#timer = setInterval(() => this.#wake(), 2_000);
    this.#timer.unref();
    this.#wake();
  }

  stop() {
    this.#running = false;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  whenStopped() { return Promise.allSettled([this.#reconciling, ...this.#sends]); }

  #wake() {
    void this.reconcile().catch(() => console.warn('[pegas] Telegram approval keyboard reconciliation failed.'));
  }

  async #sendCard(text: string, urgent: boolean, inlineButtons: TelegramKeyboard | undefined, persist: (messageId: number) => void) {
    const pending = this.bot.sendText(text, { urgent, disableLinkPreview: true, inlineButtons }).then(messageId => {
      // The Bot confirmed delivery. Persist the binding even if the channel is being reloaded.
      persist(messageId);
      if (this.#running) this.#wake();
      return messageId;
    });
    this.#sends.add(pending);
    try { return await pending; }
    finally { this.#sends.delete(pending); }
  }

  #current(card: TelegramApprovalReview): boolean {
    const { ops, tasks } = this.deps;
    const approval = ops.getApproval(card.approvalId);
    return Boolean(approval?.status === 'pending' && approval.taskId === card.taskId && approval.runId === card.runId
      && tasks.getCurrentParkedRun(tasks.getTask(card.taskId), card.runId, 'waiting_approval')
      && verifyApprovalLock(ops, approval, { expectedDigest: card.digest }).ok
      && (!isReminderApproval(approval.id) || canReviewReminder(ops, approval, this.account)));
  }

  #resolvedText(card: TelegramApprovalReview) {
    const approval = this.deps.ops.getApproval(card.approvalId);
    if (approval?.status === 'approved') return '这项审批已批准。';
    if (approval?.status === 'rejected') return approval.resolutionNote?.trim()
      ? '这项审批已拒绝，事项将按反馈继续。' : '这项审批已中止。';
    return '这项审批已失效，请查看事项当前状态。';
  }

  #binding(approvalId: string): TelegramApprovalReview | undefined {
    const approval = isTelegramReviewApproval(approvalId) ? this.deps.ops.getApproval(approvalId) : null;
    const lock = approval && getApprovalLock(this.deps.ops, approval.id);
    if (!approval || !lock) return;
    const card = { approvalId, taskId: approval.taskId, runId: approval.runId, digest: lock.sha256 };
    return this.#current(card) ? card : undefined;
  }

  async sendNotice(text: string, approvalId: string, urgent: boolean): Promise<number | undefined> {
    const card = this.#binding(approvalId);
    if (!this.#running || !this.deps.isAuthorized() || !card) return;
    const action = `查看${telegramApprovalSubject(approvalId)}`;
    const buttons = noticeButtons(telegramApprovalSubject(approvalId));
    return this.#sendCard(`${text}\n点「${action}」，或回复这条消息「${action}」。`, urgent, buttons, messageId => {
      this.deps.ops.setKv(this.#openKey(messageId), { ...card, messageId, kind: 'notice', installed: true } satisfies Card);
    });
  }

  async sendReview(text: string, review: TelegramApprovalReview, from?: Card): Promise<number | undefined> {
    if (!this.#running || !this.deps.isAuthorized() || !this.#current(review)) return;
    const previous = from?.reviewMessageId;
    if (previous) return previous;
    return this.#sendCard(text, false, reviewButtons, messageId => {
      this.deps.ops.inTransaction(() => {
        this.deps.ops.setKv(telegramApprovalReviewKey(this.externalId(messageId)), review);
        this.deps.ops.setKv(this.#openKey(messageId), { ...review, messageId, kind: 'review', installed: true } satisfies Card);
        const origin = from && this.deps.ops.getKv<Card>(this.#openKey(from.messageId));
        if (origin) this.deps.ops.setKv(this.#openKey(origin.messageId), { ...origin, reviewMessageId: messageId });
      });
    });
  }

  async handle(callback: TelegramCallback) {
    const { id, data, from, message } = callback;
    if (typeof id !== 'string' || !id || !this.#running) return;
    const answer = (text: string) => this.bot.answerCallback(id, text);
    const allowed = Number.isSafeInteger(this.ownerId) && this.ownerId > 0 && from?.id === this.ownerId
      && message?.chat?.id === this.ownerId && message.chat.type === 'private'
      && message.date !== 0 && Number.isSafeInteger(message.message_id) && message.message_id > 0;
    if (!allowed) return answer('此操作仅限 Pegas 所有者私聊。');
    if (!this.deps.isAuthorized()) return answer('此 Telegram 帐户的审批已停用。');
    const open = this.deps.ops.getKv<Card>(this.#openKey(message.message_id));
    const card = open ?? this.deps.ops.getKv<Card>(this.#closedKey(message.message_id));
    if (!card) return answer('此按钮无法核验，请打开当前审批。');
    if (!this.#current(card)) {
      if (!open) this.deps.ops.setKv(this.#openKey(card.messageId), card);
      this.#wake();
      return answer(this.#resolvedText(card));
    }
    if (data === 'apr:view' && card.kind === 'notice') {
      const preview = formatTelegramApproval(this.deps.ops, card.approvalId, this.account);
      if (!preview.review) return answer(preview.text);
      try {
        const sent = await this.sendReview(preview.text, preview.review, card);
        await answer(sent ? `已发送${telegramApprovalSubject(card.approvalId)}预览。` : this.#resolvedText(card));
      } catch {
        await answer('暂时无法发送预览，请重试。');
      }
      return;
    }
    const approved = data === 'apr:ok' && card.kind === 'review';
    if (!approved && data !== 'apr:no') return answer(`请先查看本次${telegramApprovalSubject(card.approvalId)}。`);
    if (approved && this.deps.emergencyStop?.paused) return answer('执行队列已暂停，请在桌面恢复后再批准。');
    try {
      const response = await telegramApiRequest(this.deps, `/v1/approvals/${encodeURIComponent(card.approvalId)}/resolve`, {
        sourceChannel: 'telegram', telegramApprovalAccount: this.account,
        decision: approved ? 'approved' : 'rejected', expectedPayloadDigest: card.digest,
      }, 4_000);
      await response.arrayBuffer();
      if (!response.ok && this.#current(card)) return answer('审批未完成，请刷新后重试。');
    } catch {
      if (this.#current(card)) return answer('暂未确认审批结果，请查看事项状态。');
    }
    this.#wake();
    return answer(this.#resolvedText(card));
  }

  async reconcile() {
    if (!this.#running) return;
    this.#reconciling ??= this.#project().finally(() => { this.#reconciling = undefined; });
    return this.#reconciling;
  }

  async #project() {
    const { ops } = this.deps;
    const page = ops.pageKvPrefix<Card>(this.#openPrefix, this.#cursor, 32);
    this.#cursor = '';
    let edits = 0;
    for (const { key, value: card } of page) {
      if (!this.#running || edits >= 4) break;
      this.#cursor = key;
      const active = this.deps.isAuthorized() && this.#current(card);
      if (active && card.installed) continue;
      const buttons = !active ? [] : card.kind === 'review' ? reviewButtons : noticeButtons(telegramApprovalSubject(card.approvalId));
      edits += 1;
      if (!await this.bot.setKeyboard(card.messageId, buttons) || !this.#running) continue;
      ops.inTransaction(() => {
        const latest = ops.getKv<Card>(key);
        if (!latest) return;
        if (active) ops.setKv(key, { ...latest, installed: true });
        else {
          ops.setKv(this.#closedKey(card.messageId), latest);
          ops.deleteKv(key);
        }
      });
    }
    if (page.length < 32 && this.#cursor === page.at(-1)?.key) this.#cursor = '';
  }
}
