import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function resolveTelegramProxy(explicitProxy?: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [
    explicitProxy,
    env.PEGAS_TELEGRAM_PROXY,
    env.HTTPS_PROXY,
    env.https_proxy,
    env.HTTP_PROXY,
    env.http_proxy,
    env.ALL_PROXY,
    env.all_proxy,
  ];
  for (const c of candidates) {
    const trimmed = (c ?? '').trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export function resolveTelegramApiOrigin(explicitBase?: string | null): string {
  const trimmed = (explicitBase ?? '').trim().replace(/\/+$/, '');
  return trimmed || 'https://api.telegram.org';
}

function formatFetchError(err: unknown, usedProxy: string | null): string {
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  const causePart = e?.cause?.code || e?.cause?.message || e?.message || String(err);
  if (usedProxy) {
    return `通过代理 ${usedProxy} 连接 Telegram 失败（${causePart}），请检查代理端口是否已开启并允许本地连接。`;
  }
  return `无法直连 Telegram API（${causePart}）。若本机使用代理（如 Clash/Surge），请填写「代理地址」（如 http://127.0.0.1:7890 或 socks5://127.0.0.1:7890）或自定义 API 镜像地址。`;
}

async function curlJsonRequest(
  url: string,
  method: 'GET' | 'POST',
  body: unknown,
  proxyUrl: string | null,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const sec = Math.max(3, Math.ceil(timeoutMs / 1000));
  const args = ['-sS', '-4', '--max-time', String(sec), '-w', '\n%{http_code}', '-X', method];
  if (proxyUrl) args.push('--proxy', proxyUrl);
  if (method === 'POST' && body !== undefined) {
    args.push('-H', 'content-type: application/json', '--data-raw', JSON.stringify(body));
  }
  args.push(url);
  const { stdout } = await execFileAsync('curl', args, { timeout: timeoutMs + 2000, maxBuffer: 4 * 1024 * 1024, signal });
  const lastNl = stdout.lastIndexOf('\n');
  const rawBody = lastNl >= 0 ? stdout.slice(0, lastNl) : stdout;
  const status = lastNl >= 0 ? Number(stdout.slice(lastNl + 1).trim()) || 200 : 200;
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    data = { ok: false, description: rawBody.slice(0, 200) || `HTTP ${status}` };
  }
  return { ok: status >= 200 && status < 300, status, data };
}

export async function telegramJsonRequest(
  url: string,
  opts: { method?: 'GET' | 'POST'; body?: unknown; proxyUrl?: string | null; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const method = opts.method ?? 'GET';
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const proxy = resolveTelegramProxy(opts.proxyUrl);

  // Node native fetch ignores HTTP_PROXY/SOCKS5 proxies; use curl when proxy is configured
  if (proxy) {
    try {
      return await curlJsonRequest(url, method, opts.body, proxy, timeoutMs, opts.signal);
    } catch (err) {
      throw new Error(formatFetchError(err, proxy));
    }
  }

  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await fetch(url, {
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
      body: method === 'POST' && opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, data };
  } catch (fetchErr) {
    opts.signal?.throwIfAborted();
    // Retry once via IPv4 curl (handles macOS IPv6 happy-eyeballs & system proxy environments)
    try {
      return await curlJsonRequest(url, method, opts.body, null, timeoutMs, opts.signal);
    } catch {
      throw new Error(formatFetchError(fetchErr, null));
    }
  }
}
