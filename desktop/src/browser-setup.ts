import { randomBytes } from 'node:crypto';
import { request } from 'node:http';

export function createDesktopControl(mode: 'local' | 'remote', platform = process.platform) {
  return {
    capability: mode === 'local' ? randomBytes(32).toString('hex') : undefined,
    browserLogin: mode === 'local' && (platform === 'darwin' || platform === 'linux'),
  };
}

export function sendBrowserSetup(socketPath: string, capability: string, action: 'open' | 'finish') {
  return requestDesktopControl(socketPath, capability, `/bridge/browser-profile/${action}`, action === 'open' ? 180_000 : 8_000);
}

export async function sendEmergencyControl(socketPath: string, capability: string, action: 'stop' | 'resume' | 'status') {
  const result = await requestDesktopControl(socketPath, capability, `/bridge/emergency/${action}`, action === 'resume' ? 20_000 : 5_000) as { phase?: string; message?: string } | null;
  if (!result?.phase || !result.message) throw new Error('无法确认 Pegas 的急停状态。');
  return { phase: result.phase, message: result.message };
}

function requestDesktopControl(socketPath: string, capability: string, path: string, timeoutMs: number) {
  return new Promise<unknown>((resolve, reject) => {
    const command = request({
      socketPath,
      method: 'POST',
      path,
      headers: { 'x-pegas-browser-setup': capability },
      signal: AbortSignal.timeout(timeoutMs),
    }, response => {
      response.once('error', reject);
      if (response.statusCode === 204) {
        response.resume();
        resolve(null);
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > 4_096) response.destroy(new Error('桌面控制响应异常。'));
      });
      response.once('end', () => {
        let message = 'Pegas 桌面控制暂时不可用。请确认本地服务已启动。';
        try {
          const result = JSON.parse(body) as { message?: string };
          if (response.statusCode === 200) {
            resolve(result);
            return;
          }
          if (typeof result.message === 'string') message = result.message;
        } catch {
          // An older service may return a non-JSON error.
        }
        reject(new Error(message));
      });
    });
    command.on('error', reject);
    command.end();
  });
}
