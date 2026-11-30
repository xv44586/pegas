import type { ServerResponse } from 'node:http';
import type { SseMessage } from '@pegas/contracts';

export class SseHub {
  readonly #clients = new Set<ServerResponse>();

  add(res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'heartbeat', at: new Date().toISOString() })}\n\n`);
    this.#clients.add(res);
    res.on('close', () => this.#clients.delete(res));
  }

  broadcast(message: SseMessage): void {
    const frame = `data: ${JSON.stringify(message)}\n\n`;
    for (const client of this.#clients) {
      client.write(frame);
    }
  }
}
