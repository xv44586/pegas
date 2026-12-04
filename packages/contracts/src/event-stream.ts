const maxEventSize = 256 * 1024;

export type ChatReplyStreamEvent<Receipt> =
  | { type: 'delta'; text: string }
  | { type: 'done'; receipt: Receipt }
  | { type: 'error'; code: 'chat_reply_interrupted'; message: string };

export async function* readEventFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let fragment = '';
  let data = '';
  let event = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      fragment += decoder.decode(value, { stream: true });
      const lines = /\r\n|\n|\r(?!$)/g;
      let lineStart = 0;
      for (const end of fragment.matchAll(lines)) {
        const line = fragment.slice(lineStart, end.index);
        lineStart = end.index + end[0].length;
        if (line.length > maxEventSize) throw new Error('Event stream line is too large.');
        if (!line) {
          if (data) yield { event: event || 'message', data: data.slice(0, -1) };
          data = '';
          event = '';
        } else if (line === 'data' || line.startsWith('data:')) {
          const value = line.slice(5);
          data += (value.startsWith(' ') ? value.slice(1) : value) + '\n';
          if (data.length > maxEventSize) throw new Error('Event stream frame is too large.');
        } else if (line === 'event' || line.startsWith('event:')) {
          event = line.slice(6).replace(/^ /u, '');
        }
      }
      fragment = fragment.slice(lineStart);
      if (fragment.length > maxEventSize) throw new Error('Event stream line is too large.');
    }
    fragment += decoder.decode();
    if (fragment === '\r' && data) yield { event: event || 'message', data: data.slice(0, -1) };
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
