import { createServer } from 'node:http';
import { PEGAS_VERSION } from '../packages/contracts/src/index.js';
import { resolveTelegramApiOrigin, resolveTelegramProxy, telegramJsonRequest } from '../server/src/channels/telegram/telegram-http.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isInQuietHours, readTelegramRoutingResult, TelegramBotChannel } from '../server/src/channels/telegram/bot.js';
import { assertSafeProviderUrl } from '../server/src/domain/llm-client.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('M2 Telegram Quiet Hours, SSRF Guard, Approvals & Capabilities', () => {
  it('acknowledges a routing clarification and processes the next Telegram update', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-telegram-target-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const ops = new OpsRepository(tx);
    const sent: string[] = [];
    const gateway = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      response.setHeader('content-type', 'application/json');
      if (request.url?.includes('/getUpdates')) {
        response.end(JSON.stringify({ ok: true, result: [101, 102].map((id) => ({
          update_id: id, message: { message_id: id, text: 'hello', chat: { id: 123 } },
        })) }));
        return;
      }
      sent.push((JSON.parse(Buffer.concat(chunks).toString()) as { text: string }).text);
      response.end(JSON.stringify({ ok: true, result: { message_id: 100 + sent.length } }));
    });
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    try {
      const port = (gateway.address() as { port: number }).port;
      const bot = new TelegramBotChannel('fixture', 123, ops, dir, null, { apiBaseUrl: `http://127.0.0.1:${port}` });
      await bot.pollOnce(async (update) => {
        const response = update.update_id === 101
          ? Response.json({ error: 'task_target_ambiguous', message: '请选择一个事项' }, { status: 409 })
          : Response.json({ route: 'chat', reply: '收到' });
        const result = await readTelegramRoutingResult(response);
        if (result.reply) await bot.sendText(result.reply);
      });
      expect(sent).toEqual(['请选择一个事项', '收到']);
      expect(ops.getKv<number>('telegram_last_update_id')).toBe(102);
      await expect(readTelegramRoutingResult(Response.json({ error: 'unexpected' }, { status: 409 })))
        .rejects.toThrow('routing failed (409)');
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      tx.close();
    }
  });

  it('computes overnight quiet hours accurately', () => {
    const quiet = { startHour: 23, endHour: 8 };
    expect(isInQuietHours(23, quiet)).toBe(true);
    expect(isInQuietHours(3, quiet)).toBe(true);
    expect(isInQuietHours(8, quiet)).toBe(false);
    expect(isInQuietHours(14, quiet)).toBe(false);
  });

  it('blocks cloud metadata SSRF and embedded credentials in provider URLs', () => {
    expect(() => assertSafeProviderUrl('http://169.254.169.254/latest/meta-data')).toThrow('SSRF');
    expect(() => assertSafeProviderUrl('https://user:pass@api.openai.com/v1')).toThrow('credentials');
    expect(() => assertSafeProviderUrl('file:///etc/passwd')).toThrow('http/https');
    expect(assertSafeProviderUrl('https://api.openai.com/v1').hostname).toBe('api.openai.com');
  });

  it('persists kv_state cursors and capability/connection entries cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-v2-ops-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const ops = new OpsRepository(tx);

    ops.setKv('telegram_last_update_id', 987654);
    expect(ops.getKv<number>('telegram_last_update_id')).toBe(987654);

    const now = new Date().toISOString();
    ops.upsertCapability({
      id: 'cap-docx',
      entryKind: 'capability',
      name: 'python-docx',
      status: 'active',
      configJson: '{}',
      installPath: '~/.pegas/tools/venv',
      createdAt: now,
      updatedAt: now,
    });
    expect(ops.listCapabilities('capability')).toHaveLength(1);
    tx.close();
  });

  it('supports Telegram proxy resolution, custom API mirror, and matches the workspace version', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(PEGAS_VERSION).toBe(manifest.version);
    expect(resolveTelegramProxy(' http://127.0.0.1:7890 ', {})).toBe('http://127.0.0.1:7890');
    expect(resolveTelegramProxy('', { HTTPS_PROXY: 'socks5://127.0.0.1:7891' })).toBe('socks5://127.0.0.1:7891');
    expect(resolveTelegramApiOrigin('https://tg.example.com/')).toBe('https://tg.example.com');
    expect(resolveTelegramApiOrigin('')).toBe('https://api.telegram.org');

    const srv = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: 99 }, path: req.url }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await telegramJsonRequest(`http://127.0.0.1:${port}/botTOK/sendMessage`, {
        method: 'POST',
        body: { chat_id: '5194885915', text: 'hi' },
      });
      expect(res.ok).toBe(true);
      expect(res.data.ok).toBe(true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
