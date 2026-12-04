import { resolveTelegramApiOrigin, telegramJsonRequest } from '../channels/telegram/telegram-http.js';
import type { SettingsService } from '../domain/settings-service.js';
import { HttpError } from '../domain/errors.js';

export { resolveUploadedAttachments, saveUploadedAttachment, type UploadedAttachment } from '../domain/uploaded-attachments.js';

export async function testTelegramConnection(
  settings: SettingsService,
  draft?: { botToken?: string; allowedUserId?: string; proxyUrl?: string; apiBaseUrl?: string },
): Promise<{ ok: boolean; detail: string }> {
  const stored = settings.getTelegramStored();
  const token = (draft?.botToken ?? '').trim() || stored.botToken;
  const chatId = (draft?.allowedUserId ?? '').trim() || stored.allowedUserId;
  const proxyUrl = draft?.proxyUrl !== undefined ? draft.proxyUrl.trim() : (stored.proxyUrl ?? '');
  const apiOrigin = resolveTelegramApiOrigin(draft?.apiBaseUrl !== undefined ? draft.apiBaseUrl : stored.apiBaseUrl);
  if (!token || !chatId) {
    return { ok: false, detail: '请先填写 Bot Token 与 Allowed User / Chat ID。' };
  }
  try {
    const { ok, status, data } = await telegramJsonRequest(`${apiOrigin}/bot${token}/sendMessage`, {
      method: 'POST',
      proxyUrl,
      timeoutMs: 12_000,
      body: {
        chat_id: chatId,
        text: '✅ Pegas Telegram 通道测试成功！后续将按你的设置推送简报、审批提醒与任务交付。',
      },
    });
    if (!ok || !data.ok) {
      return { ok: false, detail: String(data.description ?? `HTTP ${status}`) };
    }
    return { ok: true, detail: '测试消息已发送至你的 Telegram。' };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
