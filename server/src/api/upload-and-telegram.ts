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
      fallbackAfterFetchError: false,
      rejectRedirects: true,
      body: {
        chat_id: chatId,
        text: '✅ Pegas Telegram 通道测试成功！后续将按你的设置推送简报、审批提醒与任务交付。',
      },
    });
    if (!ok || data?.ok !== true) {
      const code = typeof data?.error_code === 'number' ? data.error_code : status;
      const detail = code === 401 || code === 404 ? 'Telegram 拒绝请求，请核对 Bot Token 与 API 地址。'
        : code === 403 ? 'Bot 可能已被屏蔽，请解除屏蔽并在私聊中发送 /start。'
        : code === 400 ? '请先向 Bot 私聊发送 /start，并核对 Allowed User / Chat ID。'
        : code === 429 ? '测试发送过于频繁，请稍后再试。'
        : status >= 300 && status < 400 ? 'Telegram API 返回重定向，请填写最终 API 地址。'
        : 'Telegram API 未确认发送成功，请检查 API 地址与服务状态，并先核对 Telegram 是否已收到消息。';
      return { ok: false, detail };
    }
    return { ok: true, detail: '测试消息已发送至你的 Telegram。' };
  } catch {
    return { ok: false, detail: '连接 Telegram 失败或超时，请检查代理是否可用、API 地址及网络连接。发送结果尚未确认，请先查看 Telegram 是否收到消息，再决定是否重试。' };
  }
}
