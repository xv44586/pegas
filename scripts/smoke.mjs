#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCompiledMigrations, readSourceMigrations } from './migration-artifacts.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function allocatePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => rejectPort(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function waitForHealthz(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'server did not respond';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) {
        return await res.json();
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/healthz: ${lastError}`);
}

async function main() {
  const useDist = process.argv.includes('--dist') || process.env.PEGAS_SMOKE_DIST === '1';
  const distEntry = join(ROOT, 'server', 'dist', 'index.js');
  const srcEntry = join(ROOT, 'server', 'src', 'index.ts');

  if (useDist && !existsSync(distEntry)) {
    throw new Error(`Compiled server entry not found at ${distEntry}. Run build first.`);
  }
  const sourceMigrations = readSourceMigrations(join(ROOT, 'server', 'src', 'storage', 'migrations'));
  if (useDist) {
    assertCompiledMigrations(sourceMigrations, join(ROOT, 'server', 'dist', 'storage', 'migrations'));
  }

  const port = await allocatePort();
  const homeDir = mkdtempSync(join(tmpdir(), 'pegas-smoke-'));
  const apiToken = 'pegas-smoke-token';
  const baseUrl = `http://127.0.0.1:${port}`;
  const spawnArgs = useDist ? [distEntry] : ['--import', 'tsx', srcEntry];
  const logs = [];
  const child = spawn(process.execPath, spawnArgs, {
    cwd: ROOT,
    env: {
      ...process.env,
      PEGAS_HOME: homeDir,
      PEGAS_HOST: '127.0.0.1',
      PEGAS_PORT: String(port),
      PEGAS_API_TOKEN: apiToken,
      PEGAS_TELEGRAM_BOT_TOKEN: '',
      PEGAS_TELEGRAM_ALLOWED_USER_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', (d) => logs.push(d.toString('utf-8')));
  child.stderr.on('data', (d) => logs.push(d.toString('utf-8')));

  const exitPromise = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
  });

  try {
    // 1. Health & SQLite migrations
    const health = await waitForHealthz(baseUrl);
    if (!health.ok || health.schemaVersion !== sourceMigrations.version) {
      throw new Error(`Unexpected /healthz payload (expected schemaVersion=${sourceMigrations.version}): ${JSON.stringify(health)}`);
    }

    // 2. Auth guard check
    const unauth = await fetch(`${baseUrl}/v1/settings`);
    if (unauth.status !== 401) {
      throw new Error(`Expected 401 without token, got ${unauth.status}`);
    }
    const authed = await fetch(`${baseUrl}/v1/settings`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    if (authed.status !== 200) {
      throw new Error(`Expected 200 with valid token, got ${authed.status}`);
    }

    // 3. SSE stream check
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/v1/sse`, {
      headers: { authorization: `Bearer ${apiToken}` },
      signal: sseController.signal,
    });
    const contentType = sseRes.headers.get('content-type') ?? '';
    if (sseRes.status !== 200 || !contentType.includes('text/event-stream')) {
      sseController.abort();
      throw new Error(`Unexpected SSE response: status=${sseRes.status} content-type=${contentType}`);
    }
    await sseRes.body?.cancel().catch(() => {});
    sseController.abort();

    // 4. Graceful shutdown
    child.kill('SIGTERM');
    const outcome = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Server did not exit within 5s after SIGTERM')), 5000)),
    ]);
    if (outcome.code !== 0 || outcome.signal !== null) {
      throw new Error(`Unexpected exit outcome: ${JSON.stringify(outcome)}`);
    }

    console.log(
      `[smoke] OK (${useDist ? 'dist' : 'tsx'}): /healthz (schemaVersion=${health.schemaVersion}), auth (401/200), SSE (/v1/sse), graceful SIGTERM shutdown`,
    );
  } catch (err) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore if already exited
    }
    await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1000))]);
    if (logs.length > 0) {
      console.error('[smoke] server output:\n' + logs.join(''));
    }
    throw err;
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

await main().catch((error) => {
  console.error('[smoke] FAILED:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
process.exit(process.exitCode ?? 0);
