import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { resolveTelegramApiOrigin, telegramJsonRequest } from '../channels/telegram/telegram-http.js';
import type { SettingsService } from '../domain/settings-service.js';

export interface UploadedAttachment {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  path: string;
}

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB

const ALLOWED_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.pdf',
  '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt',
  '.txt', '.md', '.json', '.csv', '.yaml', '.yml', '.xml', '.html', '.css',
  '.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs', '.java', '.sql', '.sh', '.log',
]);

export function saveUploadedAttachment(
  inboxFilesDir: string,
  payload: { filename?: string; mimeType?: string; base64?: string },
): UploadedAttachment {
  const rawName = basename((payload.filename ?? '').trim() || 'attachment.bin');
  const ext = extname(rawName).toLowerCase();
  if (ext && !ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported file type "${ext}". Allowed: images, PDF, Office (docx/xlsx/pptx), and text/code files.`);
  }
  const b64 = (payload.base64 ?? '').trim().replace(/^data:[^;]+;base64,/, '');
  if (!b64) throw new Error('File content (base64) is required.');
  const buf = Buffer.from(b64, 'base64');
  if (buf.byteLength === 0) throw new Error('Uploaded file is empty.');
  if (buf.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(`File too large (${(buf.byteLength / 1024 / 1024).toFixed(1)} MB). Max allowed is 20 MB.`);
  }
  const safeName = rawName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').slice(0, 120) || 'file.bin';
  const id = `att-${randomUUID().slice(0, 8)}`;
  const dir = join(inboxFilesDir, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, safeName);
  writeFileSync(filePath, buf, { mode: 0o600 });
  return {
    id,
    originalName: rawName,
    mimeType: (payload.mimeType ?? 'application/octet-stream').trim() || 'application/octet-stream',
    sizeBytes: buf.byteLength,
    path: filePath,
  };
}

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
