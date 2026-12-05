import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { readEventFrames, type ChatReplyStreamEvent, type TimelineEvent } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import type { LlmProtocol } from '../server/src/domain/llm-client.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { ChatStreamRedactor } from '../server/src/llm/chat-stream-redactor.js';
import { SessionPrivacyRedactor } from '../server/src/llm/privacy-redact.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';
import { buildConversationFeed, getFeedItemKey } from '../web/src/components/studio/conversation-feed.js';
import { fetchTimelineWithBackfill, type TimelinePageResult } from '../web/src/hooks/useWorkspaceData.js';

const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const sampleSecret = 'CROSS_FRAME_' + 'x'.repeat(24);
const firstText = '你好，先看这一句。';
const firstSecret = '_https://sample-user:' + sampleSecret.slice(0, 15) + '，';
const lastSecret = sampleSecret.slice(15) + '@example.invalid/path。';

const cases: Array<{
  protocol: LlmProtocol; initial: object[]; delta: (text: string) => object; finish: Array<object | string>;
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number };
}> = [
  { protocol: 'openai-chat', initial: [{ choices: [{ delta: { reasoning_content: 'hidden thought' } }] }],
    delta: content => ({ choices: [{ delta: { content } }] }),
    finish: [{ choices: [{ delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 2 }, cost: 0.0012 } }, '[DONE]'],
    usage: { input_tokens: 12, output_tokens: 7, cache_read_tokens: 2, cache_write_tokens: 0 } },
  { protocol: 'openai-responses', initial: [{ type: 'response.reasoning_summary_text.delta', delta: 'hidden thought' }],
    delta: delta => ({ type: 'response.output_text.delta', delta }),
    finish: [{ type: 'response.output_text.done', text: 'do not repeat' },
      { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 7, input_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 } } } }],
    usage: { input_tokens: 12, output_tokens: 7, cache_read_tokens: 2, cache_write_tokens: 3 } },
  { protocol: 'anthropic', initial: [
    { type: 'message_start', message: { usage: { input_tokens: 12, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hidden thought' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  ], delta: text => ({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } }),
    finish: [{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }, { type: 'message_stop' }],
    usage: { input_tokens: 17, output_tokens: 7, cache_read_tokens: 2, cache_write_tokens: 3 } },
  { protocol: 'gemini', initial: [{ candidates: [{ content: { parts: [{ text: 'hidden thought', thought: true }] } }] }],
    delta: text => ({ candidates: [{ content: { parts: [{ text }] } }] }),
    finish: [{ candidates: [{ finishReason: 'STOP' }], usageMetadata: {
      promptTokenCount: 12, candidatesTokenCount: 5, thoughtsTokenCount: 2, cachedContentTokenCount: 2,
    } }],
    usage: { input_tokens: 12, output_tokens: 7, cache_read_tokens: 2, cache_write_tokens: 0 } },
];

function writeFrame(response: ServerResponse, item: object | string) {
  if (typeof item === 'object' && 'type' in item && typeof item.type === 'string' && item.type.startsWith('response.')) {
    const { type, ...data } = item;
    response.write(`event: ${type}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`);
    return;
  }
  response.write(`data: ${typeof item === 'string' ? item : JSON.stringify(item)}\r\n\r\n`);
}

interface Receipt { originEventId: string; replyEventId: string; reply: string }
async function runFixture(
  protocol: LlmProtocol,
  generate: (res: ServerResponse) => Promise<void> | void,
  check: (fixture: {
    send: (id: string, signal?: AbortSignal, streamed?: boolean) => Promise<Response>;
    api: string; apiToken: string;
    tx: TransactionManager; tasks: TaskRepository; requests: Array<{ url: string; payload: Record<string, unknown> }>;
  }) => Promise<void>,
) {
  const home = await mkdtemp(join(tmpdir(), 'pegas-chat-stream-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const requests: Array<{ url: string; payload: Record<string, unknown> }> = [];
  const gateway = createServer(async (req, res) => {
    const payload = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()) as Record<string, unknown>;
    requests.push({ url: req.url ?? '', payload });
    await generate(res);
  });
  const baseUrl = await listen(gateway);
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const settings = new SettingsService(ops);
  settings.update({ baseUrl, protocol, model: 'model-without-registered-price' });
  const { server } = createApiServer({ config, tx, tasks, projects: new ProjectRepository(tx), ops, settings, sse: new SseHub(), executors: new ExecutorRegistry() });
  try {
    const api = await listen(server);
    const send = (id: string, signal?: AbortSignal, streamed = true) => fetch(api + '/v1/messages', {
      method: 'POST', headers: { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json',
        ...(streamed ? { accept: 'text/event-stream' } : {}) },
      body: JSON.stringify({ mode: 'chat', text: '简单聊聊', clientMessageId: id }),
      signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]),
    });
    await check({ send, api, apiToken: config.apiToken, tx, tasks, requests });
  } finally {
    for (const serverToClose of [server, gateway]) {
      await new Promise<void>(resolve => {
        serverToClose.closeAllConnections();
        serverToClose.close(() => resolve());
      });
    }
    tx.close();
    await rm(home, { recursive: true, force: true });
  }
}

const sharedInstant = '2026-12-05T03:00:00.000Z';

function rejectModelCall(response: ServerResponse) {
  response.writeHead(500);
  response.end();
}

function seedSplitChatPair(tasks: TaskRepository, sourceChannel: 'web' | 'telegram') {
  const origin: TimelineEvent = {
    id: 'tied-z-origin', taskId: null, runId: null, sourceChannel, externalMessageId: null,
    kind: 'user_message', content: '同毫秒提问', steerConsumedByRunId: null,
    metadata: { routedTo: 'chat' }, createdAt: sharedInstant,
  };
  const reply: TimelineEvent = {
    ...origin, id: 'tied-a-reply', kind: 'assistant_reply', content: '同毫秒回复',
    metadata: { replyToEventId: origin.id },
  };
  tasks.insertTimelineEvent(origin);
  tasks.insertTimelineEvent(reply);
  tasks.insertTimelineEvent({ ...origin, id: 'tied-m-user', content: '同毫秒无关消息', metadata: {} });
  // The first 80-record page starts at the origin. Its reply remains behind that cursor.
  for (let index = 0; index < 79; index++) {
    tasks.insertTimelineEvent({ ...origin, id: 'later-' + index, content: '后续消息 ' + index,
      createdAt: '2026-12-05T03:00:01.000Z' });
  }
  return { origin, reply };
}

describe('RT-07 main conversation causal order', () => {
  it.each(['web', 'telegram'] as const)('restores a %s reply after its origin across a real timeline cursor', async sourceChannel => {
    await runFixture('openai-chat', rejectModelCall,
      async ({ api, apiToken, tasks, requests }) => {
        const { origin, reply } = seedSplitChatPair(tasks, sourceChannel);
        const calls: Array<{ limit: number; before?: string; beforeId?: string }> = [];
        const fetchPage = async (opts: { limit: number; before?: string; beforeId?: string }): Promise<TimelinePageResult> => {
          calls.push(opts);
          const url = new URL('/v1/timeline', api);
          url.searchParams.set('limit', String(opts.limit));
          if (opts.before) url.searchParams.set('before', opts.before);
          if (opts.beforeId) url.searchParams.set('beforeId', opts.beforeId);
          const result = await fetch(url, { headers: { authorization: 'Bearer ' + apiToken } });
          expect(result.status).toBe(200);
          return await result.json() as TimelinePageResult;
        };
        const initial = await fetchPage({ limit: 80 });
        expect(initial.oldestId).toBe(origin.id);
        expect(initial.events.some(event => event.id === reply.id)).toBe(false);
        expect(buildConversationFeed(initial.events, [], true).feed[0]).toMatchObject({ ev: { id: origin.id } });

        const recovered = await fetchTimelineWithBackfill(fetchPage, { at: sharedInstant, id: reply.id });
        expect(calls.at(-1)).toEqual({ limit: 80, before: sharedInstant, beforeId: origin.id });
        expect(recovered).toMatchObject({ oldestAt: sharedInstant, oldestId: reply.id, didReachPrevNewest: true });
        expect(recovered.events.slice(0, 3).map(event => event.id)).toEqual([reply.id, 'tied-m-user', origin.id]);
        const orphaned = recovered.events.filter(event => event.id !== origin.id);
        expect(getFeedItemKey(buildConversationFeed(orphaned, [], true).feed[0]!)).toBe('ev:' + reply.id);
        const feed = buildConversationFeed(recovered.events, [], true).feed;
        expect(feed.slice(0, 4).map(getFeedItemKey)).toEqual([
          'user:tied-m-user', 'user:' + origin.id, 'ev:' + reply.id, 'user:later-0',
        ]);
        expect(requests).toEqual([]);
      });
  });

  const executablePath = process.env.PEGAS_TEST_CHROMIUM;
  it.skipIf(!executablePath)('renders the origin first after loading an older page and after reloading', async () => {
    await runFixture('openai-chat', rejectModelCall,
      async ({ api, apiToken, tasks, requests }) => {
        seedSplitChatPair(tasks, 'web');
        const webRoot = new URL('../web/', import.meta.url);
        const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright') as typeof import('../server/node_modules/playwright');
        const vitePackage = createRequire(new URL('package.json', webRoot)).resolve('vite/package.json');
        const { createServer } = await import(new URL('dist/node/index.js', pathToFileURL(vitePackage)).href) as typeof import('../web/node_modules/vite');
        const vite = await createServer({ root: fileURLToPath(webRoot), server: {
          port: 0, host: '127.0.0.1', proxy: { '/v1': { target: api, changeOrigin: true } },
        } });
        await vite.listen();
        try {
          const chrome = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
          try {
            const page = await chrome.newPage({ viewport: { width: 900, height: 640 } });
            await page.addInitScript(token => localStorage.setItem('pegas_api_token', token), apiToken);
            await page.goto(vite.resolvedUrls!.local[0]!, { waitUntil: 'domcontentloaded' });
            for (let pass = 0; pass < 2; pass++) {
              if (pass > 0) await page.reload({ waitUntil: 'domcontentloaded' });
              const origin = page.getByText('同毫秒提问', { exact: true });
              const reply = page.getByText('同毫秒回复', { exact: true });
              await origin.waitFor();
              const originNode = await origin.elementHandle();
              expect(await reply.count()).toBe(0);
              await page.getByRole('button', { name: '加载更早对话记录' }).click();
              await reply.waitFor();
              const keys = page.locator('[data-feed-key$="tied-a-reply"],[data-feed-key$="tied-m-user"],[data-feed-key$="tied-z-origin"]');
              await vi.waitFor(async () => {
                expect(await keys.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-feed-key')))).toEqual([
                  'user:tied-m-user', 'user:tied-z-origin', 'ev:tied-a-reply',
                ]);
              });
              expect(await originNode!.evaluate(node => node.isConnected)).toBe(true);
            }
            expect(requests).toEqual([]);
          } finally {
            await chrome.close();
          }
        } finally {
          await vite.close();
        }
      });
  }, 30_000);
});

describe('RT-07 V3 streamed chat', () => {
  it.each(cases)('streams safe content before the terminal frame and settles $protocol usage once', async (example) => {
    const release = Promise.withResolvers<void>();
    await runFixture(example.protocol, async (gateway) => {
      gateway.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const item of example.initial) writeFrame(gateway, item);
      const bytes = Buffer.from(`data: ${JSON.stringify(example.delta(firstText + firstSecret))}\r\n\r\n`);
      const cut = bytes.indexOf(Buffer.from('你')) + 1;
      gateway.write(bytes.subarray(0, cut));
      gateway.write(bytes.subarray(cut));
      await release.promise;
      writeFrame(gateway, example.delta(lastSecret));
      for (const item of example.finish) writeFrame(gateway, item);
      gateway.end();
    }, async ({ send, tx, tasks, requests }) => {
      const sending = send('one-stream');
      let receipt: Receipt | undefined;
      const parts: string[] = [];
      try {
        const response = await sending;
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        for await (const { data } of readEventFrames(response.body!)) {
          const item = JSON.parse(data) as ChatReplyStreamEvent<Receipt>;
          if (item.type === 'delta') {
            if (!parts.length) {
              expect(item.text).toBe(firstText);
              expect(tasks.listTimelineEvents(20)).toHaveLength(0);
              release.resolve();
            }
            parts.push(item.text);
          } else if (item.type === 'done') receipt = item.receipt;
          else throw new Error(item.message);
        }
      } finally {
        release.resolve();
      }
      expect(receipt?.reply).toBe(parts.join(''));
      expect(parts.join('')).toContain('[REDACTED_CREDENTIALS]');
      expect(parts.join('').includes(sampleSecret.slice(0, 15))).toBe(false);
      expect(parts.join('')).not.toContain('hidden thought');
      expect(tasks.getTimelineEventById(receipt!.replyEventId)?.content).toBe(receipt?.reply);
      expect(tx.db.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd FROM usage_records WHERE source='chat'").all())
        .toEqual([{ ...example.usage, estimated_cost_usd: example.protocol === 'openai-chat' ? 0.0012 : null }]);
      const replay = await send('one-stream');
      expect(replay.headers.get('content-type')).toContain('application/json');
      expect(await replay.json()).toEqual(receipt);
      expect(requests).toHaveLength(1);
      if (example.protocol === 'gemini') expect(requests[0]?.url).toMatch(/:streamGenerateContent\?alt=sse$/);
      else expect(requests[0]?.payload.stream).toBe(true);
    });
  });

  it('commits a safe partial result after a broken stream and keeps pending credentials private', async () => {
    await runFixture('gemini', gateway => {
      gateway.writeHead(200, { 'content-type': 'text/event-stream' });
      writeFrame(gateway, { candidates: [{ content: { parts: [{ text: firstText + firstSecret }] }, finishReason: 'STOP' }] });
      gateway.write('event: error\r\ndata: {"message":"opaque provider error"}\r\n\r\n');
      gateway.end();
    }, async ({ send, tx, tasks, requests }) => {
      const response = await send('interrupted');
      const stream = response.clone();
      const payload = await response.text();
      expect(payload).toContain(firstText);
      expect(payload).toContain('这次模型回复已中断');
      expect(payload).not.toContain('opaque provider error');
      expect(payload.includes(sampleSecret.slice(0, 15))).toBe(false);

      let receipt: Receipt | undefined;
      for await (const { data } of readEventFrames(stream.body!)) {
        const frame = JSON.parse(data) as ChatReplyStreamEvent<Receipt>;
        if (frame.type === 'done') receipt = frame.receipt;
      }
      if (!receipt) throw new Error('Interrupted stream did not commit a reply receipt.');
      const origin = tasks.getTimelineEventById(receipt.originEventId);
      const reply = tasks.getTimelineEventById(receipt.replyEventId);
      if (!origin || !reply) throw new Error('The committed receipt must identify both messages.');

      const tiedUserId = 'later-user-in-same-millisecond';
      expect(tasks.insertTimelineEvent({
        ...origin, id: tiedUserId, externalMessageId: null, content: '同时写入的另一条消息',
        metadata: {}, createdAt: reply.createdAt,
      })).toBe(true);
      expect(tasks.listTimelineEvents(10).at(-1)?.id).toBe(tiedUserId);
      expect(tasks.getTimelineEventById(receipt.replyEventId)).toMatchObject({
        kind: 'assistant_reply', content: receipt.reply,
        metadata: { replyToEventId: receipt.originEventId, chatInterrupted: true, chatUsageUnknown: true },
      });
      expect(tx.db.prepare("SELECT * FROM usage_records WHERE source='chat'").all()).toEqual([]);
      const replay = await send('interrupted');
      expect(await replay.json()).toEqual(receipt);
      expect(requests).toHaveLength(1);
    });
  });

  it.each([
    ['error alongside would-be text', { error: { message: 'upstream diagnostic' }, choices: [{ message: { content: 'do not publish' } }] }],
    ['oversized JSON', { choices: [{ message: { content: 'do not publish' } }], filler: 'x'.repeat(257 * 1024) }],
  ])('does not publish a compatible provider response with %s', async (_case, body) => {
    await runFixture('openai-chat', gateway => {
      gateway.writeHead(200, { 'content-type': 'application/json' });
      gateway.end(JSON.stringify(body));
    }, async ({ send, requests }) => {
      const response = await send('invalid-json-body');
      expect(response.headers.get('content-type')).toContain('application/json');
      const receipt = await response.json();
      expect(receipt.reply).toContain('这次模型回复已中断');
      expect(receipt.reply).not.toContain('do not publish');
      expect(requests).toHaveLength(1);
    });
  });

  it.each(['openai-chat', 'openai-responses'] as const)('preserves the visible refusal with %s', async (protocol) => {
    const refusal = '这个请求无法完成。';
    await runFixture(protocol, gateway => {
      gateway.writeHead(200, { 'content-type': 'text/event-stream' });
      if (protocol === 'openai-chat') {
        writeFrame(gateway, { choices: [{ delta: { refusal }, finish_reason: 'stop' }] });
        writeFrame(gateway, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7,
          prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 } } });
        writeFrame(gateway, '[DONE]');
      } else {
        writeFrame(gateway, { type: 'response.refusal.delta', delta: refusal });
        writeFrame(gateway, { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 7,
          input_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 } } } });
      }
      gateway.end();
    }, async ({ send, tx }) => {
      const response = await send('visible-refusal');
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const frames: ChatReplyStreamEvent<Receipt>[] = [];
      for await (const { data } of readEventFrames(response.body!)) frames.push(JSON.parse(data));
      expect(frames[0]).toEqual({ type: 'delta', text: refusal });
      expect(frames[1]).toMatchObject({ type: 'done', receipt: { reply: refusal } });
      expect(tx.db.prepare("SELECT cache_write_tokens FROM usage_records WHERE source='chat'").all()).toEqual([{ cache_write_tokens: 3 }]);
    });
  });

  it('settles a stream after the browser disconnects and returns the saved reply on replay', async () => {
    const release = Promise.withResolvers<void>();
    await runFixture('openai-chat', async (gateway) => {
      gateway.writeHead(200, { 'content-type': 'text/event-stream' });
      writeFrame(gateway, { choices: [{ delta: { content: firstText } }] });
      await release.promise;
      writeFrame(gateway, { choices: [{ delta: { content: '下一句。' }, finish_reason: 'stop' }] });
      writeFrame(gateway, '[DONE]');
      gateway.end();
    }, async ({ send, requests }) => {
      const controller = new AbortController();
      try {
        const response = await send('disconnect', controller.signal);
        expect((await response.body!.getReader().read()).done).toBe(false);
        controller.abort();
      } finally {
        release.resolve();
      }
      const repeat = await send('disconnect');
      expect(await repeat.json()).toMatchObject({ reply: firstText + '下一句。' });
      expect(requests).toHaveLength(1);
    });
  });

  it('matches whole-text masking at every split point for each recognized boundary', () => {
    const fixture = [
      firstText + firstSecret + lastSecret,
      '前缀，Bearer \n\u00a0' + 'K'.repeat(30) + ' 后面的字。',
      '前缀，' + ['-----BEGIN' + ' OPENSSH PRIVATE KEY-----', 'test Bearer', 'H'.repeat(70),
        '-----END' + ' OPENSSH PRIVATE KEY-----', ' 尾句。'].join('\n'),
      '前缀，' + 'sk' + '_' + 'E'.repeat(40) + ' 完成。',
    ];
    for (const text of fixture) {
      const expected = new SessionPrivacyRedactor().redact(text);
      for (let cut = 0; cut <= text.length; cut++) {
        const stream = new ChatStreamRedactor(new SessionPrivacyRedactor());
        const prefix = stream.push(text.slice(0, cut));
        expect(expected.startsWith(prefix)).toBe(true);
        expect(prefix + stream.push(text.slice(cut)) + stream.finish()).toBe(expected);
      }
    }
  });
});
