import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { OutboxDeliveryError } from '../../domain/errors.js';
import { PrivacyMasker } from '../../domain/privacy-masker.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';
import { resolveTelegramApiOrigin, telegramJsonRequest } from './telegram-http.js';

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
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat: { id: number }; message_id: number };
  };
}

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
  #running = false;
  #processingUpdates = false;

  constructor(
    private readonly botToken: string,
    private readonly allowedChatId: number,
    private readonly ops: OpsRepository,
    private readonly inboxFilesDir: string,
    private readonly quietHours: TelegramQuietHours | null = { startHour: 23, endHour: 8 },
    netOpts?: { proxyUrl?: string; apiBaseUrl?: string },
  ) {
    this.#apiOrigin = resolveTelegramApiOrigin(netOpts?.apiBaseUrl);
    this.#apiBase = `${this.#apiOrigin}/bot${botToken}`;
    this.#proxyUrl = (netOpts?.proxyUrl ?? '').trim();
  }

  async sendText(text: string, opts?: { urgent?: boolean; inlineButtons?: Array<Array<{ text: string; callback_data: string }>> }): Promise<number> {
    const silent = !opts?.urgent && isInQuietHours(new Date().getHours(), this.quietHours);
    const { ok, status, data } = await telegramJsonRequest(`${this.#apiBase}/sendMessage`, {
      method: 'POST',
      proxyUrl: this.#proxyUrl,
      body: {
        chat_id: this.allowedChatId,
        text: new PrivacyMasker().mask(text),
        disable_notification: silent,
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

  async pollOnce(onUpdate: (update: TelegramUpdate) => Promise<void>, shouldContinue = () => true): Promise<number> {
    const lastId = this.ops.getKv<number>('telegram_last_update_id') ?? 0;
    const { ok, data } = await telegramJsonRequest(`${this.#apiBase}/getUpdates?offset=${lastId + 1}&timeout=20`, {
      proxyUrl: this.#proxyUrl,
      timeoutMs: 28_000,
    });
    if (!ok || !shouldContinue()) return 0;
    const updates = (data.result as TelegramUpdate[] | undefined) ?? [];
    let processed = 0;
    this.#processingUpdates = true;
    try {
      for (const u of updates) {
        if (!shouldContinue()) break;
        const chatId = u.message?.chat.id ?? u.callback_query?.message?.chat.id;
        if (chatId === this.allowedChatId) await onUpdate(u);
        this.ops.setKv('telegram_last_update_id', u.update_id);
        processed += 1;
      }
      return processed;
    } finally {
      this.#processingUpdates = false;
    }
  }

  startPolling(onUpdate: (update: TelegramUpdate) => Promise<void>): void {
    this.#running = true;
    const loop = async () => {
      while (this.#running) {
        try {
          await this.pollOnce(onUpdate, () => this.#running);
        } catch {
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    };
    void loop();
  }

  stop(): void {
    this.#running = false;
  }
}
