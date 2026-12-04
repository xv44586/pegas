import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { summarizeProbeUsage } from '../scripts/probe-pi-rpc.js';
import { resolvePiOpenAiChatBaseUrl } from '../server/src/executor/adapters/pi-model.js';
import { readRpcLines } from '../server/src/executor/adapters/pi-rpc-lines.js';

async function collectLines(chunks: Buffer[]): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of readRpcLines(Readable.from(chunks))) lines.push(line);
  return lines;
}

describe('Pi RPC LF framing', () => {
  it('preserves Unicode separators and large payloads when UTF-8 spans chunks', async () => {
    const first = JSON.stringify({ text: '左\u2028中\u2029右' });
    const second = JSON.stringify({ text: 'a'.repeat(64_000) });
    const stream = Buffer.from(first + '\n' + second + '\n');
    const separator = stream.indexOf(Buffer.from('\u2028'));
    const lines = await collectLines([stream.subarray(0, separator + 1), stream.subarray(separator + 1)]);
    expect(lines).toEqual([first, second]);
  });

  it('rejects a truncated final record', async () => {
    await expect(collectLines([Buffer.from('{"text":"partial')])).rejects.toThrow('incomplete RPC record');
  });
});

describe('Pi model probe', () => {
  it('counts fully cached input as model usage', () => {
    expect(summarizeProbeUsage({ input: 0, cacheRead: 21, output: 4 })).toEqual({
      inputTokens: 21,
      uncachedInputTokens: 0,
      cacheReadTokens: 21,
      cacheWriteTokens: 0,
      outputTokens: 4,
    });
    expect(() => summarizeProbeUsage({ input: 0, output: 4 })).toThrow('did not report input usage');
  });

  it('uses the same gateway root for Pi and the Pegas model client', () => {
    for (const input of ['http://127.0.0.1:4312', 'http://127.0.0.1:4312/v1', 'http://127.0.0.1:4312/v1/chat/completions']) {
      expect(resolvePiOpenAiChatBaseUrl(input, 'fixture')).toBe('http://127.0.0.1:4312/v1');
    }
    expect(resolvePiOpenAiChatBaseUrl('http://127.0.0.1:4312/custom/chat/completions', 'fixture')).toBe('http://127.0.0.1:4312/custom');
  });
});
