export type TelegramTestDraft = { botToken?: string; allowedUserId?: string; proxyUrl?: string; apiBaseUrl?: string };
type TestResult = { ok: boolean; detail: string };

export async function requestTelegramTest(
  request: (path: string, init: RequestInit) => Promise<TestResult>,
  draft?: TelegramTestDraft,
): Promise<TestResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    return await request('/v1/settings/telegram/test', {
      method: 'POST', body: JSON.stringify(draft ?? {}), signal: controller.signal,
    });
  } catch {
    throw new Error(controller.signal.aborted
      ? '测试请求已超时，发送结果尚未确认。请先查看 Telegram 是否收到消息，再决定是否重试。'
      : '无法完成 Telegram 测试，请检查 Pegas 服务连接与登录状态，并先核对 Telegram 是否收到消息。');
  } finally {
    clearTimeout(timer);
  }
}
