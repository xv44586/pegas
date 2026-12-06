import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { pegasApi } from '../web/src/api/client.js';
import { TelegramSettingsCard } from '../web/src/components/TelegramSettingsCard.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
function setup() {
  vi.stubGlobal('localStorage', { getItem: () => 'fixture' });
}
it('aborts a stalled test after 20 seconds and warns about uncertain delivery', async () => {
  setup();
  vi.useFakeTimers();
  const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  vi.stubGlobal('fetch', fetchMock);
  const result = pegasApi.testTelegramSettings().catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await result).toContain('发送结果尚未确认');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
it('preserves the server result and clears its timer', async () => {
  setup();
  vi.useFakeTimers();
  const response = { ok: false, detail: '请先发送 /start' };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(response)));
  expect(await pegasApi.testTelegramSettings({ allowedUserId: '123' })).toEqual(response);
  expect(vi.getTimerCount()).toBe(0);
});
it('does not echo failed HTTP response contents', async () => {
  setup();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('private error', { status: 500 })));
  await expect(pegasApi.testTelegramSettings()).rejects.toThrow('检查 Pegas 服务');
});
it('disables save and test actions before Telegram settings finish loading', () => {
  const markup = renderToStaticMarkup(createElement(TelegramSettingsCard));
  expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>保存 Telegram 配置<\/button>/);
  expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>发送测试消息<\/button>/);
});
