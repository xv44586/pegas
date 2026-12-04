import type { Readable } from 'node:stream';

export class PiRpcRecordError extends Error {}

export async function* readRpcLines(stdout: Readable): AsyncGenerator<string> {
  let pending = '';
  stdout.setEncoding('utf8');
  for await (const chunk of stdout) {
    pending += chunk;
    let end = pending.indexOf('\n');
    while (end >= 0) {
      if (end > 8_000_000) throw new PiRpcRecordError('Pi returned an oversized record.');
      yield pending.slice(0, end);
      pending = pending.slice(end + 1);
      end = pending.indexOf('\n');
    }
    if (pending.length > 8_000_000) throw new PiRpcRecordError('Pi returned an oversized record.');
  }
  if (pending) throw new PiRpcRecordError('Pi ended with an incomplete RPC record.');
}
