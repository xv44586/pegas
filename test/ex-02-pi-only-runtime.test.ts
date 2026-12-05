import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Project } from '@pegas/contracts';
import { expect, it } from 'vitest';
import { createDesktopControl, sendEmergencyControl } from '../desktop/src/browser-setup.js';
import { waitForLocalBackend } from '../desktop/src/shell-helpers.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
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
      PEGAS_LLM_API_KEY: '',
      PEGAS_LLM_BASE_URL: 'http://127.0.0.1:1/v1',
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
    const settingsUrl = `http://127.0.0.1:${port}/v1/settings`;
    const readSettings = async () => {
      const response = await fetch(settingsUrl, { headers: { authorization: `Bearer ${auth}` }, signal: AbortSignal.timeout(5_000) });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await readSettings()).toMatchObject({
      routingV3: true,
      settings: { defaultExecutor: 'pi' },
      executors: [{ id: 'pi', ok: false, detail: 'V3 Pi RPC executable is unavailable.' }],
    });
    const tx = new TransactionManager(join(home, 'pegas.sqlite'));
    try {
      const tasks = new TaskRepository(tx, new PrivacyMasker());
      const date = new Date().toISOString();
      if (flag === undefined) {
        const writeSettings = async (patch: object) => {
          const response = await fetch(settingsUrl, {
            method: 'PUT', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
            body: JSON.stringify(patch), signal: AbortSignal.timeout(5_000),
          });
          expect(response.status).toBe(200);
          return (await response.json()).settings;
        };
        await writeSettings({ provider: 'Fixture provider', model: 'fixture-chat', approvalPolicy: 'ask' });
        const persistedSettings = tx.db.prepare("SELECT key, value_json, updated_at FROM kv_state WHERE key LIKE 'settings.runtime%'");
        const { key, value_json } = persistedSettings.get() as { key: string; value_json: string };
        const ops = new OpsRepository(tx);
        ops.setKv(key, { ...JSON.parse(value_json), defaultExecutor: 'dsh' });
        const historical = persistedSettings.get();
        expect((await readSettings()).settings).toMatchObject({ defaultExecutor: 'pi', model: 'fixture-chat' });
        expect(persistedSettings.get()).toEqual(historical);
        const expectedSettings = { defaultExecutor: 'pi', approvalPolicy: 'read_only', routerModel: 'fixture-router-next' };
        expect(await writeSettings({ ...expectedSettings, defaultExecutor: ' builtin ' })).toMatchObject({
          ...expectedSettings, provider: 'Fixture provider', model: 'fixture-chat',
        });
        expect.soft(ops.getKv(key)).toMatchObject({
          ...expectedSettings, chatModel: 'fixture-chat', providers: [{ name: 'Fixture provider' }],
        });

        const existing: Project = {
          id: 'existing-project', name: 'Existing project', description: 'Keep repository settings',
          workspacePaths: [{ alias: 'main', path: join(home, 'workspace-fixture'), isPrimary: true }],
          worktreeBootstrapCmd: 'fixture-bootstrap', defaultExecutor: 'dsh', mergePolicy: 'manual',
          allowedConnectionIds: ['fixture-connection'], archivedAt: null, createdAt: date, updatedAt: date,
        };
        new ProjectRepository(tx).upsert(existing);
        const projectUrl = `http://127.0.0.1:${port}/v1/projects`;
        const getProjects = async () => {
          const response = await fetch(projectUrl, { headers: { authorization: `Bearer ${auth}` }, signal: AbortSignal.timeout(5_000) });
          expect(response.status).toBe(200);
          return (await response.json()).projects;
        };
        const saveProject = async (project: Project) => {
          const response = await fetch(projectUrl, {
            method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
            body: JSON.stringify(project), signal: AbortSignal.timeout(5_000),
          });
          expect(response.status).toBe(201);
          return (await response.json()).project;
        };
        const storedDefault = (id: string) => tx.db.prepare('SELECT default_executor FROM projects WHERE id = ?').get(id);
        expect.soft(await getProjects()).toContainEqual({ ...existing, defaultExecutor: 'pi' });
        expect(storedDefault(existing.id)).toEqual({ default_executor: 'dsh' });
        const created = { ...existing, id: 'new-project', defaultExecutor: 'builtin' };
        expect.soft(await saveProject(created)).toEqual({ ...created, defaultExecutor: 'pi' });
        expect.soft(storedDefault(created.id)).toEqual({ default_executor: 'pi' });
        const edited = { ...existing, name: 'Updated project' };
        expect.soft(await saveProject(edited)).toEqual({ ...edited, defaultExecutor: 'pi' });
        expect.soft(storedDefault(existing.id)).toEqual({ default_executor: 'pi' });
        expect.soft(await getProjects()).toEqual(expect.arrayContaining([
          { ...created, defaultExecutor: 'pi' }, { ...edited, defaultExecutor: 'pi' },
        ]));
      }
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
