import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { waitForLocalBackend } from '../desktop/src/shell-helpers.js';

it.each([undefined, '0'])('uses only Pi in a production boot with the former runtime flag set to %s', async (flag) => {
  const home = await mkdtemp(join(tmpdir(), 'pegas-pi-only-'));
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((done) => reservation.close(() => done()));
  const auth = 'pi-only-fixture';
  const entry = fileURLToPath(new URL('../server/src/index.ts', import.meta.url));
  const child = fork(entry, [], {
    execArgv: ['--import', 'tsx'],
    env: {
      ...process.env,
      PEGAS_HOME: home,
      PEGAS_HOST: '127.0.0.1',
      PEGAS_PORT: String(port),
      PEGAS_API_TOKEN: auth,
      PEGAS_TELEGRAM_BOT_TOKEN: '',
      PEGAS_TELEGRAM_ALLOWED_USER_ID: '',
      PEGAS_V3_PI_ENTRY: undefined,
      PEGAS_V3_PI_RPC: flag,
      PEGAS_V3_PI_BIN: join(home, 'missing-pi'),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const exit = once(child, 'exit');
  try {
    await waitForLocalBackend(child, new AbortController().signal, 5_000);
    const response = await fetch(`http://127.0.0.1:${port}/v1/settings`, {
      headers: { authorization: `Bearer ${auth}` },
      signal: AbortSignal.timeout(5_000),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      routingV3: true,
      settings: { defaultExecutor: 'pi' },
      executors: [{ id: 'pi', ok: false, detail: 'V3 Pi RPC executable is unavailable.' }],
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exit;
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);
