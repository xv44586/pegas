import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);

it('rejects a compiled server terminated directly by SIGTERM', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pegas-smoke-signal-'));
  try {
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'server', 'dist'), { recursive: true });
    cpSync('scripts/smoke.mjs', join(root, 'scripts', 'smoke.mjs'));
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(join(root, 'server', 'dist', 'index.js'), `
      import { createServer } from 'node:http';
      createServer((req, res) => {
        if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, schemaVersion: 10 }));
        if (!req.headers.authorization) return res.writeHead(401).end();
        if (req.url === '/v1/sse') return res.writeHead(200, { 'content-type': 'text/event-stream' }).end();
        res.end();
      }).listen(Number(process.env.PEGAS_PORT), '127.0.0.1');
    `);
    const command = exec(process.execPath, [join(root, 'scripts', 'smoke.mjs'), '--dist'], { timeout: 4000 });
    await expect(command).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Unexpected exit outcome') });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
