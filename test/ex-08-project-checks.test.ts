import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProjectSchema, type Task } from '../packages/contracts/src/index.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import type { ExecutionRequest, ExecutorHandle, ExecutorEvent } from '../server/src/executor/adapter.js';
import { snapshotProjectSource } from '../server/src/executor/check-source-snapshot.js';
import * as docker from '../server/src/executor/project-check-docker.js';
import { enableProjectCheck, projectCheckRecovery, recoverInterruptedProjectChecks } from '../server/src/executor/project-checks.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { WorktreeManager } from '../server/src/executor/worktree-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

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

  it.each([
    { label: 'read-only', setting: 'read_only', inherited: false, changed: null, effective: 'read_only', status: 'completed', checks: 0, deliveries: 1 },
    { label: 'inherited read-only', setting: 'ask', inherited: true, changed: null, effective: 'read_only', status: 'completed', checks: 0, deliveries: 1 },
    { label: 'read-only with untracked changes', setting: 'read_only', inherited: false, changed: 'untracked', effective: 'read_only', status: 'failed', checks: 0, deliveries: 0 },
    { label: 'read-only with committed changes', setting: 'read_only', inherited: false, changed: 'committed', effective: 'read_only', status: 'failed', checks: 0, deliveries: 0 },
    { label: 'downgraded to read-only', setting: 'ask', inherited: false, changed: null, effective: 'ask', status: 'completed', checks: 0, deliveries: 1, downgrade: true },
    { label: 'downgraded to read-only with changes', setting: 'ask', inherited: false, changed: 'untracked', effective: 'ask', status: 'failed', checks: 0, deliveries: 0, downgrade: true },
    { label: 'writable', setting: 'ask', inherited: false, changed: null, effective: 'ask', status: 'failed', checks: 1, deliveries: 0 },
  ] as const)('honors $label delivery policy when a project has a check profile', async (scenario) => {
    const { setting, inherited, changed, effective, status, checks, deliveries } = scenario;
    await usingTemporaryDirectory(async (area) => {
      const config = loadConfig({ PEGAS_HOME: join(area, 'data'), PEGAS_API_TOKEN: 'fixture', PEGAS_V3_PI_RPC: '1' });
      const source = join(area, 'source');
      await mkdir(source);
      execFileSync('git', ['-C', source, 'init', '-qb', 'main']);
      execFileSync('git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'Initial']);
      await writeFile(join(config.homeDir, 'v3-project-checks.json'), JSON.stringify({
        projects: { project: { name: 'Project check', image, command: ['/bin/true'] } },
      }));
      const tx = new TransactionManager(config.dbPath);
      try {
        const now = new Date().toISOString();
        const task: Task = {
          id: 'task-fixture', title: 'Inspect project', intent: 'Summarize project files', clarifiedGoal: null,
          executorId: 'pi', status: 'running', activeRunId: 'run-fixture', projectId: 'project',
          workspaceMode: { kind: 'git_worktree', repoPath: source, baseBranch: 'main' },
          mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now,
        };
        const tasks = new TaskRepository(tx, new PrivacyMasker());
        const projects = new ProjectRepository(tx);
        const ops = new OpsRepository(tx);
        projects.upsert(ProjectSchema.parse({
          id: 'project', name: 'Fixture', defaultExecutor: 'pi', createdAt: now, updatedAt: now,
          workspacePaths: [{ alias: 'source', path: source, isPrimary: true }],
        }));
        tasks.insertTask(task);
        const settings = new SettingsService(ops, {});
        settings.update({ approvalPolicy: setting });
        const runOptions = inherited ? { triggerKind: 'resume_child' as const, parentRunId: 'run-parent' } : undefined;
        if (runOptions) {
          tasks.writeAheadQueuedRun(task, runOptions.parentRunId);
          tasks.finishRun(runOptions.parentRunId, 'waiting_approval', null, null);
          ops.setKv(`run.workspace_policy.${runOptions.parentRunId}`, 'read_only');
        }
        const executors = new ExecutorRegistry();
        const startRun = vi.fn(async ({ workingDirectory }: ExecutionRequest) => {
          // Simulate another process changing the owned tree after the baseline is recorded.
          if (changed) {
            await writeFile(join(workingDirectory, 'unverified.txt'), 'An unverified project change.\n');
            if (changed === 'committed') {
              execFileSync('git', ['-C', workingDirectory, 'add', 'unverified.txt']);
              execFileSync('git', ['-C', workingDirectory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Unverified']);
            }
          }
          if ('downgrade' in scenario) settings.update({ approvalPolicy: 'read_only' });
          return {
            ...fixtureWorker,
            async *events(): AsyncGenerator<ExecutorEvent> { yield { type: 'completed', summary: 'Inspection complete.' }; },
          };
        });
        executors.register({ id: 'pi', startRun, async healthCheck() { return { ok: true }; } });
        const manager = new RunManager({
          stores: { projects, tasks, ops, settings },
          runtime: { config, executors },
          workspace: { worktrees: new WorktreeManager(config.worktreesDir) },
          control: { sse: new SseHub() },
        });
        await manager.startRun(task, 'run-fixture', undefined, undefined, 'human', runOptions);
        await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe(status));
        expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ approvalPolicy: effective }));
        if (changed) {
          expect(tasks.getRun('run-fixture')?.errorMessage).toContain('无法确认项目改动已检查');
          expect(tasks.listArtifactsByTask(task.id)).toEqual(expect.arrayContaining([
            expect.objectContaining({ kind: 'diff', runId: 'run-fixture' }),
          ]));
        }
        expect(tx.db.prepare("SELECT count(*) AS count FROM run_audit_entries WHERE entry_type = 'project_check'").get()?.count).toBe(checks);
        expect(tx.db.prepare("SELECT count(*) AS count FROM timeline_events WHERE kind = 'delivery_card'").get()?.count).toBe(deliveries);
      } finally {
        tx.close();
      }
    });
  });

  it.each([
    { label: 'explicit auto grant', allowed: true, change: null, scheduled: ['default', 'extra'], started: ['default', 'extra'], terminal: 'completed' },
    { label: 'no automatic permission', allowed: false, change: null, scheduled: ['default'], started: ['default'], terminal: 'completed' },
    { label: 'policy revoked', allowed: true, change: 'policy', scheduled: ['default', 'extra'], started: ['default'], terminal: 'failed' },
    { label: 'edited command', allowed: true, change: 'config', scheduled: ['default', 'extra'], started: ['default'], terminal: 'failed' },
    { label: 'changed source', allowed: true, change: 'source', scheduled: ['default'], started: ['default'], terminal: 'failed' },
    { label: 'source changed after staging', allowed: true, change: 'staged', scheduled: ['default', 'extra'], started: ['default'], terminal: 'failed' },
    { label: 'unrelated optional config edited', allowed: false, change: 'unrelated', scheduled: ['default'], started: ['default'], terminal: 'completed' },
  ] as const)('isolates additional checks with $label', async ({ allowed, change, scheduled, started, terminal }) => {
    await usingTemporaryDirectory(async (area) => {
      const config = loadConfig({
        PEGAS_HOME: area, PEGAS_API_TOKEN: 'fixture', PEGAS_V3_PI_RPC: '1',
        PEGAS_V3_CHECKS_SOCKET: join(area, 'docker.sock'), PEGAS_V3_CHECKS_DOCKER_BIN: process.execPath,
      });
      const source = join(area, 'source');
      await mkdir(source);
      execFileSync('git', ['-C', source, 'init', '-q']);
      await writeFile(join(source, 'fixture.txt'), 'Current project revision.');
      const profile = { projects: { project: {
        name: 'Default', image, command: ['/bin/echo', 'default'],
        additionalChecks: [
          { id: 'extra', name: 'Extra', image, command: ['/bin/echo', 'extra'], preauthorize: true },
          { id: 'approval-only', name: 'Approval only', image, command: ['/bin/echo', 'approval-only'] },
        ],
      } } };
      const registration = join(area, 'v3-project-checks.json');
      await writeFile(registration, JSON.stringify(profile));
      let mayAutoRunAdditional = allowed;
      const executed: string[] = [];
      const engine = vi.spyOn(docker, 'runDockerProjectCheck').mockImplementation(async ({ authorize, argv }) => {
        await authorize();
        if (argv[1] === 'default' && change === 'unrelated') {
          profile.projects.project.additionalChecks[0]!.command = ['/bin/echo', 'changed'];
          await writeFile(registration, JSON.stringify(profile));
          await authorize();
        }
        if (argv[1] === 'extra') {
          if (change === 'staged') await writeFile(join(source, 'fixture.txt'), 'New revision before container start.');
          if (change === 'policy') mayAutoRunAdditional = false;
          if (change === 'config') {
            profile.projects.project.additionalChecks[0]!.command = ['/bin/echo', 'changed'];
            await writeFile(registration, JSON.stringify(profile));
          }
          await authorize();
        }
        executed.push(argv[1]!);
        return { exitCode: 0, output: 'Validated.', timedOut: false };
      });
      const tx = new TransactionManager(config.dbPath);
      try {
        insertRunningTask(tx);
        const ops = new OpsRepository(tx);
        const wrap = await enableProjectCheck({
          config, ops, taskId: 'task-fixture', runId: 'run-fixture', projectId: 'project',
          authorize: () => source,
          mayAutoRunAdditional: () => mayAutoRunAdditional,
          revokeTools: vi.fn(), publishProgress: vi.fn(), skipForBudget: () => false,
        });
        const events: ExecutorEvent[] = [];
        for await (const event of wrap!(fixtureWorker).events()) {
          events.push(event);
          if (change === 'source' && event.type === 'text_delta' && event.text.includes('Extra')) {
            await writeFile(join(source, 'fixture.txt'), 'New code after default check.');
          }
        }
        expect(engine.mock.calls.map(([{ argv }]) => argv[1])).toEqual(scheduled);
        expect(executed).toEqual(started);
        expect(events.at(-1)?.type).toBe(terminal);
        const receipts = tx.db.prepare("SELECT detail_json FROM run_audit_entries WHERE entry_type = 'project_check' ORDER BY rowid").all();
        expect(receipts.map(({ detail_json }) => JSON.parse(String(detail_json)).checkId ?? 'default')).toEqual(allowed ? ['default', 'extra'] : ['default']);
        expect(await readdir(config.tmpDir)).toEqual([]);
      } finally {
        engine.mockRestore();
        tx.close();
      }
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
