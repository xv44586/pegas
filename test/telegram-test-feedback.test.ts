import { afterEach, expect, it, vi } from 'vitest';
import { testTelegramConnection } from '../server/src/api/upload-and-telegram.js';
import { telegramJsonRequest } from '../server/src/channels/telegram/telegram-http.js';
import type { SettingsService } from '../server/src/domain/settings-service.js';
vi.mock('../server/src/channels/telegram/telegram-http.js', async (original) => ({
  ...await original<typeof import('../server/src/channels/telegram/telegram-http.js')>(),
  telegramJsonRequest: vi.fn(),
}));
const request = vi.mocked(telegramJsonRequest);
const settings = { getTelegramStored: () => ({ botToken: 'fixture', allowedUserId: '123', proxyUrl: 'http://localhost:7890' }) } as SettingsService;
afterEach(() => vi.resetAllMocks());
it('sends once using saved settings without fallback or redirects', async () => {
  request.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });
  expect((await testTelegramConnection(settings)).ok).toBe(true);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('https://api.telegram.org/botfixture/sendMessage', expect.objectContaining({
    proxyUrl: 'http://localhost:7890', fallbackAfterFetchError: false, rejectRedirects: true,
    body: expect.objectContaining({ chat_id: '123' }),
  }));
});
it('does not expose transport error contents', async () => {
  request.mockRejectedValue(new Error('private transport command'));
  const result = await testTelegramConnection(settings);
  expect(result.ok).toBe(false);
  expect(result.detail).toContain('代理');
  expect(result.detail).not.toContain('private transport command');
});
it.each([
  [401, 'Token'],
  [404, 'Token'],
  [403, '屏蔽'],
  [400, '/start'],
  [429, '频繁'],
  [302, '重定向'],
  [500, '未确认发送成功'],
])('explains HTTP %s safely', async (status, hint) => {
  request.mockResolvedValue({ ok: false, status: Number(status), data: { ok: false, description: 'private upstream content' } });
  const result = await testTelegramConnection(settings);
  expect(result.ok).toBe(false);
  expect(result.detail).toContain(hint);
  expect(result.detail).not.toContain('private upstream content');
});
it('uses Telegram error_code when HTTP status is 200 but payload reports failure', async () => {
  request.mockResolvedValue({ ok: true, status: 200, data: { ok: false, error_code: 400, description: 'private chat details' } });
  const result = await testTelegramConnection(settings);
  expect(result.ok).toBe(false);
  expect(result.detail).toContain('/start');
  expect(result.detail).not.toContain('private chat details');
});
it('does not send without credentials', async () => {
  const empty = { getTelegramStored: () => ({ botToken: '', allowedUserId: '' }) } as SettingsService;
  expect((await testTelegramConnection(empty)).ok).toBe(false);
  expect(request).not.toHaveBeenCalled();
});
