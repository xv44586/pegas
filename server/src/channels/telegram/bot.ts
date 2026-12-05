import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, OutboxDeliveryError } from '../../domain/errors.js';
import { attachmentImageType, MAX_ATTACHMENT_IMAGE_BYTES } from '../../domain/attachment-image.js';
import { saveUploadedAttachment } from '../../domain/uploaded-attachments.js';
import { PrivacyMasker } from '../../domain/privacy-masker.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';
import { resolveTelegramApiOrigin, telegramFileRequest, telegramJsonRequest } from './telegram-http.js';
import { telegramAccount } from './account.js';

export interface TelegramQuietHours {
  startHour: number; // e.g. 23
  endHour: number;   // e.g. 8
}

export function isInQuietHours(hour: number, quiet: TelegramQuietHours | null): boolean {
  if (!quiet) return false;
  if (quiet.startHour > quiet.endHour) {
    return hour >= quiet.startHour || hour < quiet.endHour;
  }
  return hour >= quiet.startHour && hour < quiet.endHour;
}

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; type?: string };
    from?: { id: number };
    text?: string;
    caption?: string;
    reply_to_message?: { message_id: number; text?: string; from?: { id: number; is_bot?: boolean }; chat?: { id: number } };
    voice?: { file_id: string; mime_type?: string };
    photo?: Array<{ file_id: string; file_size?: number; width?: number; height?: number }>;
    document?: { file_id: string; file_name?: string; mime_type?: string };
  };
  callback_query?: TelegramCallback;
}

export interface TelegramCallback {
  id: string;
  from?: { id: number };
  data?: string;
  message?: { chat: { id: number; type?: string }; message_id: number; date?: number };
}

export type TelegramKeyboard = Array<Array<{ text: string; callback_data: string }>>;
export const telegramLegacyAccountKey = 'telegram.legacy_account';
interface TelegramRoutingResult {
  route: 'chat' | 'task';
  reply?: string | null;
  task?: { id: string; title: string; activeRunId?: string | null } | null;
  queued?: boolean;
  steerAccepted?: boolean;
  steerApplied?: boolean;
  originEventId?: string;
  replyEventId?: string;
  clarificationId?: string;
  approvalRedirectId?: string;
}

export async function readTelegramRoutingResult(response: Response): Promise<TelegramRoutingResult> {
  if (response.ok) return await response.json() as TelegramRoutingResult;
  if ([400, 404, 409, 410].includes(response.status)) {
    const failure = await response.json() as { error?: string; message?: string };
    if (typeof failure.message === 'string' &&
      ['task_target_ambiguous', 'task_target_conflict', 'task_target_missing', 'project_target_ambiguous',
        'route_target_changed', 'route_target_paused', 'approval_decision_required', 'budget_decision_required', 'clarification_reply_required',
        'invalid_routing_answer', 'invalid_worker_clarification_answer', 'worker_clarification_not_found',
        'worker_clarification_closed', 'clarification_run_changed', 'clarification_not_found', 'clarification_closed', 'readback_target_required',
        'attachment_unavailable', 'message_id_conflict', 'chat_reply_interrupted', 'telegram_photo_task_account_changed', 'approval_redirect_closed', 'approval_redirect_not_found',
        'approval_already_resolved', 'approval_run_changed', 'approval_digest_required', 'approval_payload_drift', 'approval_lock_missing',
        'team_command_retired'].some((code) => code === failure.error)) {
      return { route: 'chat', reply: failure.message };
    }
  }
  throw new Error(`Telegram message routing failed (${response.status}).`);
}

export class TelegramBotChannel {
  readonly #apiOrigin: string;
  readonly #apiBase: string;
  readonly #proxyUrl: string;
  readonly #approvalCallbacks: boolean;
  readonly account: string;
  #pollAbort?: AbortController;
  #pollLoop?: Promise<void>;
  #processingUpdates = false;

  constructor(
    private readonly botToken: string,
    private readonly allowedChatId: number,
    private readonly ops: OpsRepository,
    private readonly inboxFilesDir: string,
    private readonly quietHours: TelegramQuietHours | null = { startHour: 23, endHour: 8 },
    netOpts?: { proxyUrl?: string; apiBaseUrl?: string; approvalCallbacks?: boolean },
  ) {
    this.#apiOrigin = resolveTelegramApiOrigin(netOpts?.apiBaseUrl);
    this.#apiBase = `${this.#apiOrigin}/bot${botToken}`;
    this.#proxyUrl = (netOpts?.proxyUrl ?? '').trim();
    this.#approvalCallbacks = Boolean(netOpts?.approvalCallbacks);
    this.account = telegramAccount(botToken, allowedChatId);
  }

  async sendText(text: string, opts?: { urgent?: boolean; inlineButtons?: TelegramKeyboard; disableLinkPreview?: boolean }): Promise<number> {
    const silent = !opts?.urgent && isInQuietHours(new Date().getHours(), this.quietHours);
    const { ok, status, data } = await telegramJsonRequest(`${this.#apiBase}/sendMessage`, {
      method: 'POST',
      proxyUrl: this.#proxyUrl,
      // A lost response may mean Telegram already accepted the message.
      fallbackAfterFetchError: false,
      body: {
        chat_id: this.allowedChatId,
        text: new PrivacyMasker().mask(text),
        disable_notification: silent,
        link_preview_options: opts?.disableLinkPreview ? { is_disabled: true } : undefined,
        reply_markup: opts?.inlineButtons ? { inline_keyboard: opts.inlineButtons } : undefined,
      },
    }).catch(() => {
      throw new OutboxDeliveryError('Telegram message transport failed.');
    });
    const messageId = (data?.result as { message_id?: number } | undefined)?.message_id;
    if (!ok || data?.ok !== true || typeof messageId !== 'number' || !Number.isSafeInteger(messageId) || messageId <= 0) {
      throw new OutboxDeliveryError(`Telegram rejected the message (HTTP ${status}).`);
    }
    return messageId;
  }

  async answerCallback(id: string, text: string): Promise<void> {
    await telegramJsonRequest(`${this.#apiBase}/answerCallbackQuery`, {
      method: 'POST', proxyUrl: this.#proxyUrl, timeoutMs: 2_500,
      body: { callback_query_id: id, text, cache_time: 0 },
    }).catch(() => undefined); // An expired toast cannot affect the committed decision.
  }

  async setKeyboard(messageId: number, buttons: TelegramKeyboard): Promise<boolean> {
    const response = await telegramJsonRequest(`${this.#apiBase}/editMessageReplyMarkup`, {
      method: 'POST', proxyUrl: this.#proxyUrl, timeoutMs: 3_000,
      body: { chat_id: this.allowedChatId, message_id: messageId, reply_markup: { inline_keyboard: buttons } },
    }).catch(() => undefined); // Keep the durable projection pending so the next cycle retries it.
    if (response?.ok && response.data.ok === true) return true;
    if (response?.status === 400 && typeof response.data.description === 'string') {
      return /message is not modified/i.test(response.data.description)
        || (!buttons.length && /message to edit not found/i.test(response.data.description));
    }
    return false;
  }

  // Rich delivery: sends screenshots & single-file HTML/MD reports directly into chat (no localhost dead links)
  async sendArtifactFile(filePath: string, caption: string, kind: 'photo' | 'document', urgent = false): Promise<void> {
    const endpoint = kind === 'photo' ? 'sendPhoto' : 'sendDocument';
    const field = kind === 'photo' ? 'photo' : 'document';
    const form = new FormData();
    form.append('chat_id', String(this.allowedChatId));
    form.append('caption', new PrivacyMasker().mask(caption).slice(0, 1000));
    form.append('disable_notification', String(!urgent && isInQuietHours(new Date().getHours(), this.quietHours)));
    form.append(field, new Blob([readFileSync(filePath)]), basename(filePath));
    await fetch(`${this.#apiBase}/${endpoint}`, { method: 'POST', body: form });
  }

  async receivePhoto(photo: NonNullable<NonNullable<TelegramUpdate['message']>['photo']>, messageId: number,
    isAuthorized: () => boolean, { cachedOnly = false } = {}) {
    const signal = this.#pollAbort?.signal;
    const assertAuthorized = () => {
      if (signal?.aborted || !isAuthorized()) throw new HttpError(403, 'telegram_photo_account_changed', 'Telegram 图片来源已失效。');
    };
    assertAuthorized();
    const fileId = photo.findLast((size) => size && typeof size.file_id === 'string' && /^[a-zA-Z0-9_-]{1,512}$/.test(size.file_id)
      && (size.file_size ?? 0) <= MAX_ATTACHMENT_IMAGE_BYTES && Math.max(size.width ?? 0, size.height ?? 0) <= 4096)?.file_id;
    if (!fileId) throw new HttpError(415, 'telegram_photo_unavailable', '请重新发送小于 3 MiB 的图片。');
    const key = `telegram.photo.${this.account}.${messageId}`;
    const existing = () => {
      const receipt = this.ops.getKv<{ fileId: string; id: string }>(key);
      if (receipt && receipt.fileId !== fileId) throw new HttpError(409, 'message_id_conflict', '这条 Telegram 消息已用于另一张图片。');
      return receipt && { id: receipt.id };
    };
    const cached = existing();
    if (cached || cachedOnly) return cached;
    const meta = await telegramJsonRequest(`${this.#apiBase}/getFile`, {
      method: 'POST', body: { file_id: fileId }, proxyUrl: this.#proxyUrl, rejectRedirects: true, signal,
    }).catch(() => { throw new Error('Telegram photo lookup failed.'); });
    assertAuthorized();
    if (!meta.ok && (meta.status >= 500 || meta.status === 429)) throw new Error('Telegram photo lookup failed.');
    const file = meta.data?.result as { file_path?: unknown; file_size?: number } | undefined;
    const path = file?.file_path;
    if (!meta.ok || meta.data?.ok !== true || typeof path !== 'string' || !/^photos\/[a-zA-Z0-9_-]{1,128}\.(?:jpe?g|png)$/i.test(path)
      || (file?.file_size ?? 0) > MAX_ATTACHMENT_IMAGE_BYTES) {
      throw new HttpError(415, 'telegram_photo_unavailable', '无法获取这张图，请重新发送小于 3 MiB 的图片。');
    }
    const bytes = await telegramFileRequest(`${this.#apiOrigin}/file/bot${this.botToken}/${path}`, MAX_ATTACHMENT_IMAGE_BYTES, this.#proxyUrl, signal);
    assertAuthorized();
    const mimeType = attachmentImageType(bytes);
    return this.ops.inTransaction(() => {
      const current = existing();
      if (current) return current;
      const { id } = saveUploadedAttachment(this.inboxFilesDir, {
        filename: `Telegram-${messageId}.${mimeType === 'image/png' ? 'png' : 'jpg'}`, mimeType, base64: bytes.toString('base64'),
      }, this.ops);
      this.ops.setKv(key, { fileId, id });
      return { id };
    });
  }

  get isProcessingUpdates(): boolean { return this.#processingUpdates; }

  async pollOnce(onUpdate: (update: TelegramUpdate) => Promise<void>, shouldContinue = () => true, signal?: AbortSignal): Promise<number> {
    const cursor = this.#approvalCallbacks ? `telegram_last_update_id.${this.account}` : 'telegram_last_update_id';
    const legacyCursor = this.#approvalCallbacks && this.ops.getKv(telegramLegacyAccountKey) === this.account
      ? this.ops.getKv<number>('telegram_last_update_id') : null;
    let lastId = this.ops.getKv<number>(cursor) ?? legacyCursor ?? 0;
    const query = new URLSearchParams({ offset: String(lastId + 1), timeout: '20',
      allowed_updates: JSON.stringify(this.#approvalCallbacks ? ['message', 'callback_query'] : ['message']) });
    const { ok, data } = await telegramJsonRequest(`${this.#apiBase}/getUpdates?${query}`, {
      proxyUrl: this.#proxyUrl,
      timeoutMs: 28_000,
      signal,
    });
    if (!shouldContinue()) return 0;
    if (!ok || data.ok !== true || !Array.isArray(data.result)) throw new Error('Telegram rejected the update poll.');
    const updates = (data.result as TelegramUpdate[] | undefined) ?? [];
    let processed = 0;
    this.#processingUpdates = true;
    try {
      for (const u of updates) {
        if (!shouldContinue()) break;
        if (!Number.isSafeInteger(u.update_id) || u.update_id <= lastId) continue;
        if (u.message?.chat.id === this.allowedChatId || (this.#approvalCallbacks && u.callback_query)) await onUpdate(u);
        lastId = u.update_id;
        if ((this.ops.getKv<number>(cursor) ?? 0) < lastId) this.ops.setKv(cursor, lastId);
        processed += 1;
      }
      return processed;
    } finally {
      this.#processingUpdates = false;
    }
  }

  startPolling(onUpdate: (update: TelegramUpdate) => Promise<void>): void {
    if (this.#pollLoop) return;
    this.#pollAbort = new AbortController();
    const signal = this.#pollAbort.signal;
    const loop = async () => {
      while (!signal.aborted) {
        try {
          await this.pollOnce(onUpdate, () => !signal.aborted, signal);
        } catch {
          try { await delay(3_000, undefined, { signal }); }
          catch { return; }
        }
      }
    };
    this.#pollLoop = loop().finally(() => { this.#pollLoop = undefined; });
  }

  stop(): void {
    this.#pollAbort?.abort();
  }

  whenStopped() { return this.#pollLoop; }
}
