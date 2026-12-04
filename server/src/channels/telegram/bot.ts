import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OutboxDeliveryError } from '../../domain/errors.js';
import { PrivacyMasker } from '../../domain/privacy-masker.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';
import { resolveTelegramApiOrigin, telegramJsonRequest } from './telegram-http.js';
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
    reply_to_message?: { message_id: number };
    voice?: { file_id: string; mime_type?: string };
    photo?: Array<{ file_id: string }>;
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
  task?: { id: string; title: string } | null;
  originEventId?: string;
  replyEventId?: string;
  clarificationId?: string;
  approvalRedirectId?: string;
}

export async function readTelegramRoutingResult(response: Response): Promise<TelegramRoutingResult> {
  if (response.ok) return await response.json() as TelegramRoutingResult;
  if ([400, 404, 409].includes(response.status)) {
    const failure = await response.json() as { error?: string; message?: string };
    if (typeof failure.message === 'string' &&
      ['task_target_ambiguous', 'task_target_conflict', 'task_target_missing', 'project_target_ambiguous',
        'route_target_changed', 'route_target_paused', 'approval_decision_required', 'budget_decision_required', 'clarification_reply_required',
        'invalid_routing_answer', 'invalid_worker_clarification_answer', 'worker_clarification_not_found',
        'worker_clarification_closed', 'clarification_run_changed', 'clarification_not_found', 'clarification_closed', 'readback_target_required',
        'attachment_unavailable', 'message_id_conflict', 'approval_redirect_closed', 'approval_redirect_not_found',
        'approval_already_resolved', 'approval_run_changed', 'approval_digest_required', 'approval_payload_drift', 'approval_lock_missing'].some((code) => code === failure.error)) {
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

  async downloadFile(fileId: string, eventId: string, fallbackName: string): Promise<string> {
    const infoRes = await fetch(`${this.#apiBase}/getFile?file_id=${encodeURIComponent(fileId)}`);
    const info = (await infoRes.json()) as { result?: { file_path?: string } };
    const remotePath = info.result?.file_path;
    if (!remotePath) throw new Error('Telegram getFile returned no file_path');
    const fileRes = await fetch(`https://api.telegram.org/file/bot${this.botToken}/${remotePath}`);
    const buf = Buffer.from(await fileRes.arrayBuffer());
    const dir = join(this.inboxFilesDir, eventId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const localPath = join(dir, basename(remotePath) || fallbackName);
    writeFileSync(localPath, buf, { mode: 0o600 });
    return localPath;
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
