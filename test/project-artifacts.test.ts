import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@pegas/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import type { ExecutorEvent } from '../server/src/executor/adapter.js';
import { createPiRpcAdapter } from '../server/src/executor/adapters/pi-rpc-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { WorktreeManager } from '../server/src/executor/worktree-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';
import { createPiFixture } from './fixtures/pi-rpc-process.js';

function git(path: string, ...args: string[]): string {
  return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function createRepo(path: string, committed = true): string {
  mkdirSync(path);
  git(path, 'init', '-b', 'main');
  if (!committed) return '';
  writeFileSync(join(path, 'README.md'), 'keepawake project\n');
  git(path, 'add', 'README.md');
  git(path, '-c', 'user.name=Pegas Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Initial project');
  return git(path, 'rev-parse', 'HEAD');
}

describe('Independent Git project artifacts', () => {
  let root: string;
  let workDir: string;
  let worktreesDir: string;
  let target: string;
  let targetCommit: string;
  let tx: TransactionManager;
  let tasks: TaskRepository;
  let runManager: RunManager;
  let executors: ExecutorRegistry;
  let server: ReturnType<typeof createApiServer>['server'];
  let base: string;
  const token = 'project-artifacts-test-token';

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-project-artifact-')));
    workDir = join(root, 'pegas');
    target = join(root, 'keepawake');
    createRepo(workDir);
    targetCommit = createRepo(target);
    const config = loadConfig({ PEGAS_HOME: join(root, 'home'), PEGAS_API_TOKEN: token, PEGAS_V3_PI_RPC: '1' });
    worktreesDir = config.worktreesDir;
    tx = new TransactionManager(config.dbPath);
    tasks = new TaskRepository(tx, new PrivacyMasker());
    const projects = new ProjectRepository(tx);
    const ops = new OpsRepository(tx);
    executors = new ExecutorRegistry();
    const sse = new SseHub();
    const settings = new SettingsService(ops, {
      PEGAS_LLM_MODEL: 'fixture', PEGAS_LLM_BASE_URL: 'http://127.0.0.1:1/v1', PEGAS_LLM_API_KEY: token,
    }, 'pi');
    const worktrees = new WorktreeManager(worktreesDir);
    runManager = new RunManager({
      stores: { projects, tasks, ops, settings },
      runtime: { config, executors },
      workspace: { worktrees },
      control: { sse },
    });
    ({ server } = createApiServer({ config, tx, tasks, projects, ops, sse, executors, runManager }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(root, { recursive: true, force: true });
  });

  function createTask(status: Task['status']): Task {
    const now = new Date().toISOString();
    const task: Task = {
      id: 'task-keepawake', title: 'Make a small Mac tool', intent: 'Create keepawake',
      projectId: null, clarifiedGoal: null, status, executorId: 'pi', workerProfile: 'general',
      executionMode: 'standard', workspaceMode: { kind: 'directory', targetPath: workDir },
      sourceChannel: 'web', upstreamTaskIds: [], activeRunId: status === 'running' ? 'run-keepawake' : null,
      reopenedCount: 0, mergedAt: null, createdAt: now, updatedAt: now,
    };
    tasks.insertTask(task);
    return task;
  }

  function post(taskId: string, path: string, authenticated = true) {
    return fetch(`${base}/v1/tasks/${taskId}/artifacts/project`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authenticated ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ path }),
    });
  }

  async function detail(taskId: string) {
    const res = await fetch(`${base}/v1/tasks/${taskId}`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    return res.json();
  }

  function stubArtifactEvents(events: (workspace: string) => ExecutorEvent[]) {
    executors.register({
      id: 'pi',
      async healthCheck() { return { ok: true }; },
      async startRun(request) {
        return {
          pgid: null,
          async *events() { yield* events(request.workingDirectory); },
          async steer() {},
          async resolveApproval() {},
          async cancel() {},
        };
      },
    });
  }

  it('registers a clean, approved Git repo from a Pi RPC final response', async () => {
    const task = createTask('running');
    expect(git(target, 'status', '--porcelain')).toBe('');
    const summary = 'keepawake 已完成。';
    const declarations = JSON.stringify([{ path: target, title: 'keepawake' }, { path: target }]);
    const text = [summary, '', '```pegas-project-artifacts', declarations, '```'].join('\n');
    const { binary, trace } = createPiFixture(root, 'complete', {
      text, expectedPrompt: 'pegas-project-artifacts', registeredTools: ['list_dir', 'read_file', 'search_text', 'edit_file', 'create_file', 'delete_file', 'run_command'],
    });
    executors.register(createPiRpcAdapter(process.execPath, binary));
    await runManager.startRun(task, 'run-keepawake', undefined, undefined, 'human', { grantedDirs: [target] });

    await vi.waitFor(() => {
      const run = tasks.getRun('run-keepawake');
      expect(run?.status, [run?.errorMessage, existsSync(trace) ? readFileSync(trace, 'utf8') : null].filter(Boolean).join('\n')).toBe('succeeded');
    });
    const result = await detail(task.id);
    expect(result.runs[0]).toMatchObject({ worktreePath: join(worktreesDir, `${task.id}-run-keepawake`), summary });
    expect(result.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'project', runId: 'run-keepawake', title: 'keepawake', filePath: target,
        project: { source: 'delivery', branch: 'main', commit: targetCommit },
      }),
      expect.objectContaining({ kind: 'diff', diff: expect.objectContaining({ ownedSnapshot: true, files: [] }) }),
    ]));
    expect(result.artifacts).toHaveLength(2);
    expect(result.events.find((event: { kind: string }) => event.kind === 'delivery_card').content).toBe(summary);
  });

  it('rejects a symlink escape even when the executor emits an explicit project event', async () => {
    const task = createTask('running');
    symlinkSync(target, join(workDir, 'linked-keepawake'), 'dir');
    git(workDir, 'add', 'linked-keepawake');
    git(workDir, '-c', 'user.name=Pegas Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Track symlink');
    stubArtifactEvents((workspace) => [
      { type: 'artifact_produced', kind: 'project', filePath: join(workspace, 'linked-keepawake'), title: 'escape', mimeType: 'inode/directory' },
      { type: 'completed', summary: '已完成。' },
    ]);
    await runManager.startRun(task, 'run-keepawake');
    await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('completed'));
    const result = await detail(task.id);
    expect(result.artifacts).not.toContainEqual(expect.objectContaining({ kind: 'project' }));
    expect(result.audit).toEqual(expect.arrayContaining([expect.objectContaining({ entryType: 'artifact_skipped' })]));
  });

  it('does not publish an approved project event from a failed run', async () => {
    const task = createTask('running');
    stubArtifactEvents(() => [
      { type: 'artifact_produced', kind: 'project', filePath: target, title: 'keepawake', mimeType: 'inode/directory' },
      { type: 'failed', error: 'worker failed' },
    ]);
    await runManager.startRun(task, 'run-keepawake', undefined, undefined, 'human', { grantedDirs: [target] });
    await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('failed'));
    expect((await detail(task.id)).artifacts).not.toContainEqual(expect.objectContaining({ kind: 'project' }));
  });

  it('backfills a completed historical task without a run and verifies idempotency, auth and path validation', async () => {
    const task = createTask('completed');
    const alias = join(root, 'alias');
    symlinkSync(target, alias, 'dir');
    expect((await post(task.id, target, false)).status).toBe(401);
    expect((await post(task.id, 'keepawake')).status).toBe(400);
    expect((await post(task.id, root)).status).toBe(400);
    expect((await post(task.id, join(target, 'README.md'))).status).toBe(400);
    expect((await post('no-such-task', target)).status).toBe(404);
    const first = await post(task.id, target);
    expect(first.status).toBe(200);
    const firstArtifact = (await first.json()).artifact;
    const second = await post(task.id, alias);
    expect(second.status).toBe(200);
    expect((await second.json()).artifact.id).toBe(firstArtifact.id);

    const result = await detail(task.id);
    expect(result.task).toMatchObject({ status: 'completed', activeRunId: null });
    expect(result.runs).toEqual([]);
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0]).toMatchObject({
      runId: null, filePath: target, kind: 'project',
      project: { source: 'backfill', branch: 'main', commit: targetCommit },
    });

    const empty = join(root, 'new-repo');
    createRepo(empty, false);
    const emptyResult = await post(task.id, empty);
    expect(emptyResult.status).toBe(200);
    expect((await emptyResult.json()).artifact.project).toEqual({ source: 'backfill', branch: 'main', commit: null });
  });

  it('rejects backfill while the task is running', async () => {
    const task = createTask('running');
    expect((await post(task.id, target)).status).toBe(409);
    expect(tasks.listArtifactsByTask(task.id)).toEqual([]);
  });
});
