import { request } from 'node:http';
import { join } from 'node:path';

export function sendBrowserSetup(home: string, capability: string, action: 'open' | 'finish') {
  return new Promise<void>((resolve, reject) => {
    const command = request({
      socketPath: join(home, 'run-bridge.sock'),
      method: 'POST',
      path: `/bridge/browser-profile/${action}`,
      headers: { 'x-pegas-browser-setup': capability },
      signal: AbortSignal.timeout(action === 'open' ? 180_000 : 8_000),
    }, response => {
      response.once('error', reject);
      if (response.statusCode === 204) {
        response.resume();
        resolve();
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > 4_096) response.destroy(new Error('浏览器启动响应异常。'));
      });
      response.once('end', () => {
        let message = 'Pegas 浏览器暂时不可用。请确认本地服务已启动。';
        try {
          const result = JSON.parse(body) as { message?: string };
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
