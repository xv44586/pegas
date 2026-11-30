import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveProviderEndpoint, UniversalLlmClient } from '../server/src/domain/llm-client.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Magpie-Style Multi-Protocol LLM Client & Provider Pool', () => {
  it('normalizes bare hosts, /v1 paths, and full endpoints across all 4 protocols', () => {
    expect(resolveProviderEndpoint('openai-chat', 'https://api.deepseek.com', 'deepseek-chat')).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(resolveProviderEndpoint('openai-chat', 'https://api.deepseek.com/v1/', 'deepseek-chat')).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(resolveProviderEndpoint('openai-chat', 'https://relay.example.com/custom/chat/completions', 'm')).toBe('https://relay.example.com/custom/chat/completions');
    expect(resolveProviderEndpoint('openai-responses', 'http://127.0.0.1:3425/v1', 'gpt-5')).toBe('http://127.0.0.1:3425/v1/responses');
    expect(resolveProviderEndpoint('anthropic', 'https://api.anthropic.com', 'claude-sonnet-4')).toBe('https://api.anthropic.com/v1/messages');
    expect(resolveProviderEndpoint('gemini', 'https://generativelanguage.googleapis.com', 'gemini-2.5-flash')).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
  });

  it('calls all 4 real HTTP protocols, fetches /models, and fails over to fallback provider', async () => {
    const server = createServer((req, res) => {
      const url = req.url ?? '/';
      if (url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'claude-sonnet-4' }] }));
        return;
      }
      if (url === '/fail/v1/chat/completions') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate_limit' }));
        return;
      }
      if (url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok-openai-chat' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
        return;
      }
      if (url === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ output_text: 'ok-responses', usage: { input_tokens: 8, output_tokens: 4 } }));
        return;
      }
      if (url === '/v1/messages') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok-anthropic' }], usage: { input_tokens: 9, output_tokens: 3 } }));
        return;
      }
      if (url.includes(':generateContent')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok-gemini' }] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 } }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    try {
      const c1 = new UniversalLlmClient({ protocol: 'openai-chat', baseUrl: base, apiKey: 'k', provider: 'p', model: 'm' });
      expect((await c1.completeText([{ role: 'user', content: 'hi' }])).content).toBe('ok-openai-chat');
      expect((await c1.listModels()).models).toContain('deepseek-chat');

      const c2 = new UniversalLlmClient({ protocol: 'openai-responses', baseUrl: base, apiKey: 'k', provider: 'p', model: 'm' });
      expect((await c2.completeText([{ role: 'user', content: 'hi' }])).content).toBe('ok-responses');

      const c3 = new UniversalLlmClient({ protocol: 'anthropic', baseUrl: base, apiKey: 'k', provider: 'p', model: 'm' });
      expect((await c3.completeText([{ role: 'user', content: 'hi' }])).content).toBe('ok-anthropic');

      const c4 = new UniversalLlmClient({ protocol: 'gemini', baseUrl: base, apiKey: 'k', provider: 'p', model: 'm' });
      expect((await c4.completeText([{ role: 'user', content: 'hi' }])).content).toBe('ok-gemini');

      // Test automatic primary -> fallback failover
      const home = mkdtempSync(join(tmpdir(), 'pegas-pool-'));
      dirs.push(home);
      const tx = new TransactionManager(join(home, 'pegas.sqlite'));
      const settings = new SettingsService(new OpsRepository(tx), {});
      settings.update({
        providers: [
          { id: 'primary', name: 'Primary', protocol: 'openai-chat', baseUrl: `${base}/fail/v1`, apiKey: 'k1', defaultModel: 'm1', models: ['m1'], enabled: true },
          { id: 'backup', name: 'Backup', protocol: 'anthropic', baseUrl: base, apiKey: 'k2', defaultModel: 'claude', models: ['claude'], enabled: true },
        ],
        activeChatProviderId: 'primary',
        fallbackProviderId: 'backup',
      });
      const fbRes = await settings.completeChatWithFallback([{ role: 'user', content: 'hello' }]);
      expect(fbRes.content).toBe('ok-anthropic');
      tx.close();
    } finally {
      server.close();
    }
  });

  it('retries completeJson without response_format/temperature when provider rejects strict JSON mode with HTTP 400', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
        receivedBodies.push(parsed);
        if (parsed.response_format || parsed.temperature !== undefined) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'response_format is not supported for this model' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: '{"action":"route_to_chat","confidence":0.9}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const client = new UniversalLlmClient({
        protocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'k',
        provider: 'StrictGateway',
        model: 'strict-model',
      });
      const result = await client.completeJson([{ role: 'user', content: 'hi' }]);
      expect(receivedBodies).toHaveLength(2);
      expect(receivedBodies[0]?.response_format).toEqual({ type: 'json_object' });
      expect(receivedBodies[1]?.response_format).toBeUndefined();
      expect(receivedBodies[1]?.temperature).toBeUndefined();
      expect(result.content).toContain('"route_to_chat"');
    } finally {
      server.close();
    }
  });
});
