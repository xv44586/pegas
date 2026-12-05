import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function waitForLocalBackend(child: ChildProcess, signal: AbortSignal, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const finish = (result: string | Error) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('error', finish);
      child.off('exit', onExit);
      child.off('disconnect', onDisconnect);
      signal.removeEventListener('abort', onAbort);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'pegas:server-listening') return;
      const address = 'bridgeAddress' in message ? message.bridgeAddress : undefined;
      if (typeof address !== 'string' || Buffer.byteLength(address) > 256 || !isAbsolute(address) || address.includes('\0')) {
        finish(new Error('本地服务返回的控制地址无效。'));
        return;
      }
      finish(address);
    };
    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) =>
      finish(new Error(`本地服务在就绪前退出（${exitSignal ?? `退出码 ${code}`}）。`));
    const onDisconnect = () => finish(new Error('本地服务就绪通道在启动时断开。'));
    const onAbort = () => finish(new Error('已取消桌面启动。'));
    const timer = setTimeout(() => finish(new Error('等待本地服务就绪超时。')), timeoutMs);
    child.on('message', onMessage);
    child.on('error', finish);
    child.on('exit', onExit);
    child.on('disconnect', onDisconnect);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    else if (child.exitCode !== null || child.signalCode !== null) onExit(child.exitCode, child.signalCode);
    else if (!child.connected) onDisconnect();
  });
}

export function isAllowedNavigationUrl(
  rawUrl: string | undefined,
  trustedOrigins: ReadonlySet<string>,
): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && trustedOrigins.has(parsed.origin);
  } catch {
    return false;
  }
}

export function inheritLoginShellPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const current = env.PATH ?? '';
  if (platform !== 'darwin') return current;
  try {
    const shell = env.SHELL || '/bin/zsh';
    const out = execFileSync(shell, ['-ilc', 'printf %s "$PATH"'], {
      timeout: 3000,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) {
      const merged = Array.from(new Set([...out.split(':'), ...current.split(':')].filter(Boolean)));
      return merged.join(':');
    }
  } catch {
    // Fall back to existing PATH
  }
  return current;
}

export function validateWindowBounds(
  saved: WindowBounds | null,
  displays: DisplayWorkArea[],
  defaults: WindowBounds = { width: 1280, height: 820 },
): WindowBounds {
  if (!saved || saved.width < 480 || saved.height < 360) return defaults;
  if (saved.x === undefined || saved.y === undefined || displays.length === 0) {
    return { width: saved.width, height: saved.height };
  }
  const visible = displays.some(
    (d) =>
      saved.x! + 80 >= d.x &&
      saved.x! < d.x + d.width - 80 &&
      saved.y! + 60 >= d.y &&
      saved.y! < d.y + d.height - 60,
  );
  return visible ? saved : { width: saved.width, height: saved.height };
}

export function loadWindowBounds(homeDir = join(homedir(), '.pegas')): WindowBounds | null {
  const file = join(homeDir, 'window-state.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as WindowBounds;
  } catch {
    return null;
  }
}

export function saveWindowBounds(bounds: WindowBounds, homeDir = join(homedir(), '.pegas')): void {
  try {
    mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(homeDir, 'window-state.json'), JSON.stringify(bounds, null, 2), { mode: 0o600 });
  } catch {
    // Non-fatal
  }
}

export function appendDesktopLog(level: 'INFO' | 'ERROR', message: string, homeDir = join(homedir(), '.pegas')): string {
  const logDir = join(homeDir, 'logs');
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logFile = join(logDir, 'desktop.log');
  appendFileSync(logFile, `[${new Date().toISOString()}] [${level}] ${message}\n`, { mode: 0o600 });
  return logFile;
}

export function loadRendererPort(homeDir: string): number {
  try {
    const port = Number(readFileSync(join(homeDir, 'desktop-renderer-port'), 'utf8'));
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0;
  } catch {
    return 0;
  }
}

export function saveRendererPort(homeDir: string, port: number): void {
  writeFileSync(join(homeDir, 'desktop-renderer-port'), String(port), { mode: 0o600 });
}

export function resolveDesktopEndpoint(env: NodeJS.ProcessEnv = process.env): {
  mode: 'local' | 'remote';
  apiBaseUrl: string;
  apiToken: string;
} {
  const remoteUrl = (env.PEGAS_REMOTE_URL ?? '').trim().replace(/\/+$/, '');
  if (remoteUrl) {
    return { mode: 'remote', apiBaseUrl: remoteUrl, apiToken: env.PEGAS_API_TOKEN ?? '' };
  }
  const port = env.PEGAS_PORT ?? '4310';
  return { mode: 'local', apiBaseUrl: `http://127.0.0.1:${port}`, apiToken: env.PEGAS_API_TOKEN ?? 'pegas-local-dev' };
}
