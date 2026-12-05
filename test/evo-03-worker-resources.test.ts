import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Run, Task } from '../packages/contracts/src/index.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SleepGuard } from '../server/src/executor/caffeinate.js';
import { PortAllocator } from '../server/src/executor/port-allocator.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { prepareRunWorkspace } from '../server/src/executor/run-workspace.js';
import { protectedProjectRoot } from '../server/src/executor/run-workspace-source.js';
import { WorktreeManager } from '../server/src/executor/worktree-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

function makeTask(id: string, activeRunId: string | null, status: Task['status'] = 'running'): Task {
  const now = new Date().toISOString();
  return {
    id,
    projectId: null,
    title: `Task ${id}`,
    intent: 'test intent',
    clarifiedGoal: 'test goal',
    workspaceMode: { kind: 'scratch' },
    workerProfile: 'general',
    executionMode: 'standard',
    executorId: 'mock',
    status,
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId,
    createdAt: now,
    updatedAt: now,
  };
}

function makeRun(id: string, taskId: string, overrides: Partial<Run> = {}): Run {
  const now = new Date().toISOString();
  return {
    id,
    taskId,
    executorId: 'mock',
    executionMode: 'standard',
    status: 'running',
    parentRunId: null,
    triggerKind: 'initial',
    triggerInstruction: null,
    pgid: null,
    leaseExpiresAt: null,
    branchName: null,
    worktreePath: null,
    worktreeCleanedAt: null,
    executorSessionRef: null,
    contextSnapshotPath: null,
    summary: null,
    errorMessage: null,
    startedAt: now,
    finishedAt: null,
    createdAt: now,
    ...overrides,
  };
}

describe('P1 Lifecycle & Resource Management (Wave 2 Batch 2A)', () => {
  it('keeps standalone candidate tasks separate and honors an explicitly selected plain directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-v3-private-workdir-'));
    const config = loadConfig({ PEGAS_HOME: join(home, 'data'), PEGAS_API_TOKEN: '{{SECRET_evo03_local}}', PEGAS_V3_PI_RPC: '1' });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const projects = new ProjectRepository(tx);
    const ops = new OpsRepository(tx);
    const executors = new ExecutorRegistry();
    const selected = join(home, 'selected');
    mkdirSync(selected);
    const starts = new Map<string, string>();
    executors.register({
      id: 'mock',
      async healthCheck() { return { ok: true }; },
      async startRun(request) {
        starts.set(request.taskId, request.workingDirectory);
        return {
          pgid: null,
          async *events() { yield { type: 'completed', summary: 'Fixture complete.' }; },
          async steer() {},
          async resolveApproval() {},
          async cancel() {},
        };
      },
    });
    const manager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse: new SseHub() },
    });
    try {
      for (const [id, mode] of [
        ['standalone-1', { kind: 'none' }],
        ['standalone-2', { kind: 'none' }],
        ['explicit-directory', { kind: 'directory', targetPath: selected }],
      ] satisfies Array<[string, Task['workspaceMode']]>) {
        const task = { ...makeTask(id, `run-${id}`), workspaceMode: mode };
        tasks.insertTask(task);
        await manager.startRun(task, `run-${id}`);
        await vi.waitFor(() => expect(tasks.getTask(id)?.status).toBe('completed'));
      }
      const privateRoot = join(realpathSync(config.worktreesDir), 'standalone');
      expect(starts.get('standalone-1')).toMatch(privateRoot + '/');
      expect(starts.get('standalone-2')).toMatch(privateRoot + '/');
      expect(starts.get('standalone-1')).not.toBe(starts.get('standalone-2'));
      expect(starts.get('explicit-directory')).toBe(realpathSync(selected));
    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('rejects a configured protected Git source before creating a candidate worktree', async () => {
    const area = mkdtempSync(join(tmpdir(), 'pegas-v3-protected-project-'));
    const config = loadConfig({ PEGAS_HOME: join(area, 'custom-data'), PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: 'fixture' });
    const tx = new TransactionManager(config.dbPath);
    try {
      const tasks = new TaskRepository(tx, new PrivacyMasker());
      const worktrees = new WorktreeManager(config.worktreesDir);
      const create = vi.spyOn(worktrees, 'create');
      const protectedRepo = join(area, '.ssh', 'fixture');
      const dataRepo = join(config.homeDir, 'fixture');
      for (const repo of [protectedRepo, dataRepo]) {
        mkdirSync(repo, { recursive: true });
        execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
        writeFileSync(join(repo, 'sample.txt'), 'synthetic source');
        execFileSync('git', ['-C', repo, 'add', 'sample.txt']);
        execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Initial']);
      }
      const link = join(area, 'apparently-normal');
      symlinkSync(protectedRepo, link);
      const linked = join(area, 'linked-project');
      execFileSync('git', ['-C', protectedRepo, 'worktree', 'add', '-qb', 'linked', linked]);
      for (const [index, repoPath] of [protectedRepo, dataRepo, link, linked].entries()) {
        const id = `protected-${index}`;
        const runId = `run-${id}`;
        const task = { ...makeTask(id, runId), workspaceMode: { kind: 'git_worktree' as const, repoPath, baseBranch: 'main' } };
        tasks.insertTask(task);
        await expect(prepareRunWorkspace({
          task, runId, homeDir: config.homeDir, candidateRoot: config.worktreesDir,
          tasks, projects: new ProjectRepository(tx), ops: new OpsRepository(tx), worktrees,
        })).rejects.toThrow('受保护');
      }
      expect(create).not.toHaveBeenCalled();
    } finally {
      tx.close();
      rmSync(area, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'darwin')('keeps macOS Library roots out of main and secondary workspace grants', async () => {
    const area = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-v3-library-policy-')));
    const userHome = join(area, 'user');
    const preferences = join(userHome, 'Library', 'Preferences');
    const prefsLink = join(area, 'linked-assets');
    const source = join(area, 'source');
    const ordinaryAssets = join(area, 'assets');
    for (const path of [preferences, source, ordinaryAssets]) mkdirSync(path, { recursive: true });
    symlinkSync(preferences, prefsLink);
    const config = loadConfig({ PEGAS_HOME: join(area, 'data'), PEGAS_API_TOKEN: 'fixture' });
    const tx = new TransactionManager(config.dbPath);
    vi.stubEnv('HOME', userHome);
    try {
      expect(protectedProjectRoot('/Library/Preferences', '/Library/Preferences', config.homeDir)).toBe(true);
      expect(protectedProjectRoot('/library', '/library', config.homeDir)).toBe(true);
      const tasks = new TaskRepository(tx, new PrivacyMasker());
      const projects = new ProjectRepository(tx);
      const ops = new OpsRepository(tx);
      const worktrees = new WorktreeManager(config.worktreesDir);
      const workspace = { homeDir: config.homeDir, candidateRoot: config.worktreesDir, tasks, projects, ops, worktrees };
      for (const [id, targetPath] of [['direct', preferences], ['linked', prefsLink]]) {
        const runId = `run-${id}`;
        const task: Task = { ...makeTask(id, runId), workspaceMode: { kind: 'directory', targetPath } };
        tasks.insertTask(task);
        tasks.insertRun(makeRun(runId, id));
        await expect(prepareRunWorkspace({ ...workspace, task, runId })).rejects.toThrow('受保护');
        expect(ops.getKv(`run.workspace.${runId}`)).toBeNull();
      }
      execFileSync('git', ['-C', source, 'init', '-qb', 'main']);
      execFileSync('git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
        'commit', '--allow-empty', '-qm', 'Initial']);
      const now = new Date().toISOString();
      const project = projects.upsert({
        id: 'library-test', name: 'Library test', description: '', defaultExecutor: 'pi', mergePolicy: 'manual',
        worktreeBootstrapCmd: null, allowedConnectionIds: [], archivedAt: null, createdAt: now, updatedAt: now,
        workspacePaths: [
          { alias: 'source', path: source, isPrimary: true },
          { alias: 'ordinary', path: ordinaryAssets, isPrimary: false },
          { alias: 'restricted', path: prefsLink, isPrimary: false },
        ],
      });
      const runId = 'run-project';
      const task: Task = { ...makeTask('project', runId), projectId: project.id, workspaceMode: { kind: 'none' } };
      tasks.insertTask(task);
      tasks.insertRun(makeRun(runId, task.id));
      const prepared = await prepareRunWorkspace({ ...workspace, task, runId });
      expect(prepared?.branchName).toBeTruthy();
      expect(prepared?.externalAliases).toEqual(['ordinary']);
      expect(prepared?.authorizeExternal?.('ordinary')).toBe(ordinaryAssets);
      expect(() => prepared?.authorizeExternal?.('restricted')).toThrow('registered secondary directory');
    } finally {
      vi.unstubAllEnvs();
      tx.close();
      rmSync(area, { recursive: true, force: true });
    }
  });

  it('PortAllocator.allocatePair rolls back on 1-port exhaustion and release() is idempotent', () => {
    // 3 ports total: pair1 takes (4100, 4101), leaving only 4102
    const allocator = new PortAllocator(4100, 4102);
    const pair1 = allocator.allocatePair();
    expect([pair1.api, pair1.web]).toEqual([4100, 4101]);

    // Second allocatePair must fail atomically without leaking port 4102
    expect(() => allocator.allocatePair()).toThrow(/exhausted/i);

    // Release pair1 -> all 3 ports (4100, 4101, 4102) must now be available
    pair1.release();
    const pair2 = allocator.allocatePair();
    expect([pair2.api, pair2.web]).toEqual([4100, 4101]);

    // Calling pair1.release() a second time must be a no-op and NOT evict pair2's ports
    pair1.release();
    expect(() => allocator.allocatePair()).toThrow(/exhausted/i);

    // Releasing pair2 frees its ports and allows a fresh allocation
    pair2.release();
    const pair3 = allocator.allocatePair();
    expect([pair3.api, pair3.web]).toEqual([4100, 4101]);
    pair3.release();
  });

  it('TaskRepository.listOrphanActiveTasks accurately captures running/queued tasks without active runs', () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-orphan-tasks-'));
    const tx = new TransactionManager(join(home, 'test.db'));
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    try {
      // 1. Orphan running task (no runs at all)
      tasks.insertTask(makeTask('task-orphan-running', 'run-missing-1', 'running'));
      // 2. Orphan queued task (only has a terminal failed run)
      tasks.insertTask(makeTask('task-orphan-queued', 'run-old-failed', 'queued'));
      tasks.insertRun(makeRun('run-old-failed', 'task-orphan-queued', { status: 'failed', finishedAt: '2025-01-01T00:00:00.000Z' }));
      // 3. Healthy running task (has an active running run)
      tasks.insertTask(makeTask('task-healthy-running', 'run-active-1', 'running'));
      tasks.insertRun(makeRun('run-active-1', 'task-healthy-running', { status: 'running' }));
      // 4. Healthy queued task (has an active queued run via writeAheadQueuedRun)
      const taskWriteAhead = makeTask('task-healthy-queued', null, 'clarifying');
      tasks.insertTask(taskWriteAhead);
      tasks.writeAheadQueuedRun(taskWriteAhead, 'run-wa-1');
      // 5. Completed task (not active, must never appear in orphans)
      tasks.insertTask(makeTask('task-completed', 'run-done-1', 'completed'));
      tasks.insertRun(makeRun('run-done-1', 'task-completed', {
        status: 'succeeded',
        branchName: 'pegas/task-completed-run-done-1',
        worktreePath: join(home, 'worktrees', 'task-completed-run-done-1'),
        finishedAt: '2025-01-01T00:00:00.000Z',
      }));

      const orphanIds = tasks.listOrphanActiveTasks().map((t) => t.id).sort();
      expect(orphanIds).toEqual(['task-orphan-queued', 'task-orphan-running']);

      // Verify writeAheadQueuedRun persisted queued run + queued task atomically
      expect(tasks.getTask('task-healthy-queued')?.status).toBe('queued');
      expect(tasks.getTask('task-healthy-queued')?.activeRunId).toBe('run-wa-1');
      expect(tasks.listZombieRuns().map((r) => r.id)).toContain('run-wa-1');

    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('RunManager.cancelAllActive cancels all active runs in parallel, enforces timeout, and releases SleepGuard', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-cancel-all-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'cancel-all-test', PEGAS_MAX_CONCURRENT_WORKERS: '4' });
    const tx = new TransactionManager(config.dbPath);
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();
    const sleepGuard = new SleepGuard();
    const releaseSpy = vi.spyOn(sleepGuard, 'release');

    const cancelledRuns: string[] = [];
    const resolvers = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();

    executors.register({
      id: 'mock',
      async healthCheck() {
        return { ok: true };
      },
      async startRun(req) {
        const done = Promise.withResolvers<void>();
        resolvers.set(req.runId, done);
        let cancelled = false;
        return {
          pgid: null,
          async *events() {
            await done.promise;
            if (!cancelled) yield { type: 'completed', summary: 'done' };
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {
            cancelled = true;
            cancelledRuns.push(req.runId);
            await new Promise((r) => setTimeout(r, 20));
            done.resolve();
          },
        };
      },
    });

    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse, sleepGuard },
    });
    try {
      const t1 = makeTask('task-drain-1', 'run-drain-1', 'running');
      const t2 = makeTask('task-drain-2', 'run-drain-2', 'running');
      tasks.insertTask(t1);
      tasks.insertTask(t2);

      await Promise.all([
        runManager.startRun(t1, 'run-drain-1', 'work 1'),
        runManager.startRun(t2, 'run-drain-2', 'work 2'),
      ]);
      await vi.waitFor(() => expect(runManager.activeCount()).toBe(2));

      await runManager.cancelAllActive(2000);
      expect(cancelledRuns.sort()).toEqual(['run-drain-1', 'run-drain-2']);
      expect(runManager.activeCount()).toBe(0);
      expect(releaseSpy).toHaveBeenCalled();
    } finally {
      for (const r of resolvers.values()) r.resolve();
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('never launches an executor after cancellation during workspace initialization', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-wt-cancel-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'workspace-fixture' });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const worktrees = new WorktreeManager(join(home, 'worktrees'));
    const entered = Promise.withResolvers<void>();
    const initialized = Promise.withResolvers<{ worktreePath: string; branchName: string }>();
    vi.spyOn(worktrees, 'create').mockImplementation(() => {
      entered.resolve();
      return initialized.promise;
    });
    const executors = new ExecutorRegistry();
    const startAdapter = vi.fn(async () => { throw new Error('unexpected adapter start'); });
    executors.register({ id: 'mock', healthCheck: async () => ({ ok: true }), startRun: startAdapter });
    const manager = new RunManager({
      stores: { projects: new ProjectRepository(tx), tasks, ops: new OpsRepository(tx) },
      runtime: { config, executors },
      workspace: { worktrees },
      control: { sse: new SseHub() },
    });
    try {
      execFileSync('git', ['init', '-b', 'main', home], { stdio: 'pipe' });
      const task: Task = {
        ...makeTask('task-workspace', 'run-workspace'),
        workspaceMode: { kind: 'git_worktree', repoPath: home, baseBranch: 'main' },
      };
      tasks.insertTask(task);
      const starting = manager.startRun(task, 'run-workspace');
      await entered.promise;
      await manager.cancel(task.id);
      initialized.resolve({ worktreePath: home, branchName: 'pegas/task-workspace-run-workspace' });
      await starting;
      expect(startAdapter).not.toHaveBeenCalled();
      expect(tasks.getTask(task.id)?.status).toBe('cancelled');
      expect(manager.getSlotStatus().activeRegular).toBe(0);
    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('WorktreeManager async create rolls back worktree directory and branch when bootstrapCmd fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-wt-rollback-'));
    const repoPath = join(root, 'repo');
    const worktreesDir = join(root, 'worktrees');
    try {
      execFileSync('git', ['init', '-b', 'main', repoPath], { stdio: 'pipe' });
      execFileSync('git', ['-C', repoPath, 'config', 'user.email', 'test@pegas.local'], { stdio: 'pipe' });
      execFileSync('git', ['-C', repoPath, 'config', 'user.name', 'Pegas Test'], { stdio: 'pipe' });
      writeFileSync(join(repoPath, 'README.md'), '# test\n');
      execFileSync('git', ['-C', repoPath, 'add', 'README.md'], { stdio: 'pipe' });
      execFileSync('git', ['-C', repoPath, 'commit', '-m', 'init'], { stdio: 'pipe' });

      const manager = new WorktreeManager(worktreesDir);
      const expectedPath = join(worktreesDir, 'task-wt-1-run-wt-1');
      const expectedBranch = 'pegas/task-wt-1-run-wt-1';

      await expect(
        manager.create({
          repoPath,
          taskId: 'task-wt-1',
          runId: 'run-wt-1',
          baseBranch: 'main',
          bootstrapCmd: 'echo failing && exit 1',
        }),
      ).rejects.toThrow();

      expect(existsSync(expectedPath)).toBe(false);
      const branches = execFileSync('git', ['-C', repoPath, 'branch', '--list', expectedBranch], { encoding: 'utf-8' }).trim();
      expect(branches).toBe('');

      const earlier = join(worktreesDir, 'task-wt-2-run-wt-2');
      await expect(manager.create({
        repoPath, taskId: 'task-wt-2', runId: 'run-wt-2', baseBranch: 'main',
        bootstrapCmd: 'echo retained-output > result.txt && exit 1',
      })).rejects.toThrow();
      expect(readFileSync(join(earlier, 'result.txt'), 'utf8')).toContain('retained-output');
      const retained = execFileSync('git', ['-C', repoPath, 'branch', '--list', 'pegas/task-wt-2-run-wt-2'], { encoding: 'utf-8' });
      expect(retained).toContain('pegas/task-wt-2-run-wt-2');

      const hooks = join(repoPath, '.git', 'hooks');
      execFileSync('git', ['-C', repoPath, 'config', 'core.hooksPath', hooks], { stdio: 'pipe' });
      writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      await expect(manager.create({
        repoPath, taskId: 'task-wt-3', runId: 'run-wt-3', baseBranch: 'main',
      })).rejects.toThrow();
      expect(existsSync(join(worktreesDir, 'task-wt-3-run-wt-3'))).toBe(false);
      const registry = execFileSync('git', ['-C', repoPath, 'worktree', 'list', '--porcelain'], { encoding: 'utf-8' });
      expect(registry).not.toContain('task-wt-3-run-wt-3');

    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
