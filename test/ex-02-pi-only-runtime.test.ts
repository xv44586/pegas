import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createDesktopControl, sendEmergencyControl } from '../desktop/src/browser-setup.js';
import { waitForLocalBackend } from '../desktop/src/shell-helpers.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

it.each([undefined, '0'])('uses only Pi in a production boot with the former runtime flag set to %s', async (flag) => {
  const home = await mkdtemp(join(tmpdir(), 'pegas-pi-only-'));
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((done) => reservation.close(() => done()));
  const auth = 'pi-only-fixture';
  const { capability } = createDesktopControl('local', 'win32');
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
      PEGAS_DESKTOP_BROWSER_SETUP: capability,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const exit = once(child, 'exit');
  try {
    const bridgeAddress = await waitForLocalBackend(child, new AbortController().signal, 5_000);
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
    const tx = new TransactionManager(join(home, 'pegas.sqlite'));
    try {
      const tasks = new TaskRepository(tx, new PrivacyMasker());
      const date = new Date().toISOString();
      const task = {
        id: 'failed-pi-task', projectId: null, activeRunId: null, title: 'Review current runtime', intent: 'Review',
        clarifiedGoal: null, executorId: 'pi', status: 'failed', workerProfile: 'general', executionMode: 'standard',
        workspaceMode: { kind: 'none' }, reopenedCount: 0, mergedAt: null, upstreamTaskIds: [], createdAt: date, updatedAt: date,
      } as const;
      tasks.insertTask({ ...task, upstreamTaskIds: [] });
      const invalidRetry = await fetch(`http://127.0.0.1:${port}/v1/tasks/${task.id}/reopen`, {
        method: 'POST',
        headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
        body: JSON.stringify({ executorId: 'builtin' }),
        signal: AbortSignal.timeout(5_000),
      });
      expect(invalidRetry.status).toBe(400);
      expect(await invalidRetry.json()).toMatchObject({ error: 'executor_unavailable' });
      expect(tasks.getTask(task.id)).toMatchObject({ activeRunId: null, executorId: 'pi', status: 'failed', reopenedCount: 0 });
      expect(tasks.listRunsByTask(task.id)).toEqual([]);
    } finally {
      tx.close();
    }
    if (flag === undefined) {
      await expect(sendEmergencyControl(bridgeAddress, 'wrong-capability', 'status')).rejects.toThrow();
      await sendEmergencyControl(bridgeAddress, capability!, 'stop');
      await expect.poll(() => sendEmergencyControl(bridgeAddress, capability!, 'status'))
        .toMatchObject({ phase: 'stopped' });
      await expect(sendEmergencyControl(bridgeAddress, capability!, 'resume')).resolves.toMatchObject({ phase: 'running' });
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exit;
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);
