import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../server/src/config.js';
import type { ExecutorHandle, ExecutorEvent } from '../server/src/executor/adapter.js';
import { snapshotProjectSource } from '../server/src/executor/check-source-snapshot.js';
import * as docker from '../server/src/executor/project-check-docker.js';
import { enableProjectCheck, projectCheckRecovery, recoverInterruptedProjectChecks } from '../server/src/executor/project-checks.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';

const image = `sha256:${'a'.repeat(64)}`;

function insertRunningTask(tx: TransactionManager): void {
  tx.db.exec(`
    INSERT INTO tasks (id, title, intent, workspace_mode_json, executor_id, status, active_run_id, created_at, updated_at)
    VALUES ('task-fixture', 'Project check', 'Check a fixture', '{"kind":"none"}', 'pi', 'running', 'run-fixture', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    INSERT INTO runs (id, task_id, executor_id, status, created_at)
    VALUES ('run-fixture', 'task-fixture', 'pi', 'running', CURRENT_TIMESTAMP);
  `);
}

async function usingTemporaryDirectory(run: (area: string) => Promise<void>) {
  const area = await realpath(await mkdtemp(join(tmpdir(), 'pegas-ex08-test-')));
  try {
    await run(area);
  } finally {
    await rm(area, { recursive: true, force: true });
  }
}

async function collectEvents(handle: ExecutorHandle): Promise<ExecutorEvent[]> {
  const events = [];
  for await (const event of handle.events()) events.push(event);
  return events;
}

const fixtureWorker: ExecutorHandle = {
  pgid: 1,
  async cancel() {},
  async steer() {},
  async resolveApproval() {},
  async *events() { yield { type: 'completed', summary: 'Changed the test fixture.' }; },
};

describe('EX-08 isolated project checks', () => {
  it.skipIf(process.platform === 'win32')('makes a private snapshot of tracked and untracked source without linked or protected files', async () => {
    await usingTemporaryDirectory(async (area) => {
      const source = join(area, 'source');
      const stage = join(area, 'stage');
      await mkdir(source);
      await mkdir(stage);
      execFileSync('git', ['-C', source, 'init', '-q']);
      await writeFile(join(source, 'edited.txt'), 'first version');
      await writeFile(join(source, '.env'), 'simulated credential');
      const keychains = join(source, 'Library', 'Keychains');
      await mkdir(keychains, { recursive: true });
      await writeFile(join(keychains, 'fixture.keychain-db'), 'simulated credential');
      await writeFile(join(source, '.gitignore'), 'ignored.txt\n');
      await writeFile(join(area, 'outside.txt'), 'outside fixture');
      await writeFile(join(source, 'ignored.txt'), 'ignored fixture');
      await writeFile(join(source, 'untracked.txt'), 'untracked source');
      await symlink(join(area, 'outside.txt'), join(source, 'link.txt'));
      await link(join(area, 'outside.txt'), join(source, 'hardlink.txt'));
      execFileSync('git', ['-C', source, 'add', 'edited.txt', '.env', 'Library/Keychains/fixture.keychain-db', '.gitignore', 'link.txt', 'hardlink.txt']);
      const digest = await snapshotProjectSource(source, stage);
      expect(await readdir(stage)).toEqual(['.gitignore', 'edited.txt', 'untracked.txt']);
      expect(await readFile(join(stage, 'edited.txt'), 'utf8')).toBe('first version');
      await writeFile(join(stage, 'edited.txt'), 'changed by the check');
      expect(await readFile(join(source, 'edited.txt'), 'utf8')).toBe('first version');
      expect(await snapshotProjectSource(source)).toBe(digest);
      await writeFile(join(source, 'edited.txt'), 'other version');
      expect(await snapshotProjectSource(source)).not.toBe(digest);
    });
  });

  it('fails with a trusted check receipt when the configured engine is unavailable', async () => {
    await usingTemporaryDirectory(async (area) => {
      const config = loadConfig({ PEGAS_HOME: area, PEGAS_API_TOKEN: 'fixture', PEGAS_V3_PI_RPC: '1' });
      const tx = new TransactionManager(config.dbPath);
      try {
        insertRunningTask(tx);
        await writeFile(join(area, 'v3-project-checks.json'), JSON.stringify({ projects: { project: { name: 'Project check', image, command: ['/bin/true'] } } }));
        const ops = new OpsRepository(tx);
        const revokeTools = vi.fn();
        const wrap = await enableProjectCheck({
          config, ops, taskId: 'task-fixture', runId: 'run-fixture', projectId: 'project',
          authorize: () => { throw new Error('unavailable engine never accesses source'); },
          revokeTools, publishProgress: vi.fn(), skipForBudget: () => false,
        });
        expect(wrap).toBeDefined();
        const events = await collectEvents(wrap!(fixtureWorker));
        expect(events.map((e) => e.type)).toEqual(['text_delta', 'failed']);
        expect(events[1]).toMatchObject({ type: 'failed', error: expect.stringContaining('项目检查「Project check」不可用') });
        expect(revokeTools).toHaveBeenCalledOnce();
        const audit = tx.db.prepare("SELECT detail_json FROM run_audit_entries WHERE run_id = ? AND entry_type = 'project_check'").get('run-fixture');
        expect(JSON.parse(String(audit?.detail_json))).toMatchObject({ status: 'unavailable' });
        expect(await readdir(config.tmpDir)).toEqual([]);
      } finally {
        tx.close();
      }
    });
  });

  it('removes the snapshot when the initial Docker lease cannot be persisted', async () => {
    await usingTemporaryDirectory(async (area) => {
      const config = loadConfig({
        PEGAS_HOME: area, PEGAS_API_TOKEN: 'fixture', PEGAS_V3_PI_RPC: '1',
        PEGAS_V3_CHECKS_SOCKET: join(area, 'docker.sock'), PEGAS_V3_CHECKS_DOCKER_BIN: process.execPath,
      });
      const source = join(area, 'source');
      await mkdir(source);
      execFileSync('git', ['-C', source, 'init', '-q']);
      await writeFile(join(source, 'fixture.txt'), 'some project content');
      await writeFile(join(area, 'v3-project-checks.json'), JSON.stringify({ projects: { project: { name: 'Project check', image, command: ['/bin/true'] } } }));
      const tx = new TransactionManager(config.dbPath);
      const engine = vi.spyOn(docker, 'runDockerProjectCheck').mockImplementation(async ({ claim }) => {
        claim();
        throw new Error('test must fail before launching the container');
      });
      const ops = new OpsRepository(tx);
      const persist = vi.spyOn(ops, 'setKv').mockImplementationOnce(() => { throw new Error('lease write failed'); });
      try {
        insertRunningTask(tx);
        const wrap = await enableProjectCheck({
          config, ops, taskId: 'task-fixture', runId: 'run-fixture', projectId: 'project',
          authorize: () => source, revokeTools: vi.fn(), publishProgress: vi.fn(), skipForBudget: () => false,
        });
        const events = await collectEvents(wrap!(fixtureWorker));
        expect(engine).toHaveBeenCalledOnce();
        expect(persist).toHaveBeenCalledOnce();
        expect(events.at(-1)).toMatchObject({ type: 'failed', error: expect.stringContaining('lease write failed') });
        expect(await readdir(config.tmpDir)).toEqual([]);
        expect(ops.getKv('project-check.leases')).toBeNull();
      } finally {
        engine.mockRestore();
        tx.close();
      }
    });
  });

  it('retries a not-yet-due recovery in the background without another Run', async () => {
    await usingTemporaryDirectory(async (area) => {
      const config = loadConfig({
        PEGAS_HOME: area, PEGAS_API_TOKEN: 'fixture', PEGAS_V3_PI_RPC: '1',
        PEGAS_V3_CHECKS_SOCKET: join(area, 'docker.sock'), PEGAS_V3_CHECKS_DOCKER_BIN: process.execPath,
      });
      const tx = new TransactionManager(config.dbPath);
      const ops = new OpsRepository(tx);
      const recovery = projectCheckRecovery(config, ops);
      const cleanup = vi.spyOn(docker, 'removeCheckContainer').mockRejectedValueOnce(new Error('engine offline')).mockResolvedValue(undefined);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      try {
        const scratch = join(await realpath(config.tmpDir), 'project-check-recovery');
        await mkdir(scratch);
        const lease = {
          name: 'pegas-check-00000000-0000-0000-0000-000000000000',
          scratch, socket: config.projectCheckEngine!.socket, owner: 'previous-service', engineId: 'fixture-engine',
          reconcileAfter: Date.now() + 8_000,
        };
        ops.setKv('project-check.leases', [lease]);
        await recoverInterruptedProjectChecks(config, ops);
        recovery.start();
        vi.advanceTimersByTime(5_000);
        await recovery.waitForIdle();
        expect(cleanup).not.toHaveBeenCalled();
        expect(ops.getKv('project-check.leases')).toEqual([lease]);
        vi.advanceTimersByTime(5_000);
        await recovery.waitForIdle();
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(ops.getKv('project-check.leases')).toEqual([lease]);
        vi.advanceTimersByTime(5_000);
        await recovery.waitForIdle();
        expect(cleanup).toHaveBeenCalledTimes(2);
        expect(ops.getKv('project-check.leases')).toEqual([]);
        expect(await readdir(config.tmpDir)).toEqual([]);
      } finally {
        recovery.stop();
        vi.useRealTimers();
        cleanup.mockRestore();
        tx.close();
      }
    });
  });
});
