import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { getApprovalLock } from '../server/src/domain/approval-lock.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import {
  captureGitBaseline,
  collectRunGitDiffArtifacts,
  readParsedDiffArtifact,
} from '../server/src/executor/git-diff-collector.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { WorktreeManager } from '../server/src/executor/worktree-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(baseDir: string): string {
  const repoDir = join(baseDir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@pegas.local']);
  git(repoDir, ['config', 'user.name', 'Pegas Test']);
  writeFileSync(join(repoDir, 'app.ts'), 'export const version = 1;\n', 'utf-8');
  git(repoDir, ['add', 'app.ts']);
  git(repoDir, ['commit', '-m', 'chore: initial commit']);
  return repoDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Git diff artifact collector', () => {
  it('captures commits made in a newly created sibling worktree while ignoring unrelated existing worktrees', () => {
    const root = makeTempDir('pegas-git-wt-');
    const repoDir = initTempGitRepo(root);
    const artifactsDir = join(root, 'artifacts');
    const unrelatedWt = join(root, 'wt-unrelated');
    const agentWt = join(root, 'wt-agent-fix');

    // Create an unrelated pre-existing worktree before the run starts
    git(repoDir, ['worktree', 'add', '-b', 'feat/unrelated', unrelatedWt, 'main']);
    writeFileSync(join(unrelatedWt, 'unrelated.txt'), 'leave me alone\n', 'utf-8');

    const baseline = captureGitBaseline(repoDir);
    expect(baseline).not.toBeNull();
    expect(baseline!.worktrees.size).toBe(2);

    // Simulate an agent following AGENTS.md: keep main repo clean, create a sibling worktree and commit
    git(repoDir, ['worktree', 'add', '-b', 'fix/image-vision', agentWt, 'main']);
    writeFileSync(join(agentWt, 'app.ts'), 'export const version = 2;\nexport const vision = true;\n', 'utf-8');
    writeFileSync(join(agentWt, 'vision.ts'), 'export function parseImage() { return true; }\n', 'utf-8');
    git(agentWt, ['add', 'app.ts', 'vision.ts']);
    git(agentWt, ['commit', '-m', 'fix(gw-05): add vision support']);

    const collected = collectRunGitDiffArtifacts({
      baseline,
      workDir: repoDir,
      artifactsDir,
      taskId: 'task-wt-1',
      runId: 'run-wt-1',
    });

    expect(collected).toHaveLength(1);
    expect(collected[0]!.kind).toBe('diff');
    expect(collected[0]!.title).toContain('fix/image-vision');
    expect(collected[0]!.title).toContain('2 个文件');

    const parsed = readParsedDiffArtifact(collected[0]!.filePath, artifactsDir);
    expect(parsed).not.toBeNull();
    expect(parsed!.branch).toBe('fix/image-vision');
    expect(parsed!.commits.some((c) => c.includes('fix(gw-05): add vision support'))).toBe(true);
    expect(parsed!.files).toEqual([
      { path: 'app.ts', add: 2, del: 1 },
      { path: 'vision.ts', add: 1, del: 0 },
    ]);
    expect(parsed!.lines.some((line) => line.includes('+export const vision = true;'))).toBe(true);
  });

  it('captures uncommitted edits and untracked files in working directory', () => {
    const root = makeTempDir('pegas-git-dirty-');
    const repoDir = initTempGitRepo(root);
    const artifactsDir = join(root, 'artifacts');

    const baseline = captureGitBaseline(repoDir);
    writeFileSync(join(repoDir, 'app.ts'), 'export const version = 99;\n', 'utf-8');
    writeFileSync(join(repoDir, 'notes.md'), '# Notes\nhello\n', 'utf-8');

    const collected = collectRunGitDiffArtifacts({
      baseline,
      workDir: repoDir,
      artifactsDir,
      taskId: 'task-dirty-1',
      runId: 'run-dirty-1',
    });

    expect(collected).toHaveLength(1);
    const parsed = readParsedDiffArtifact(collected[0]!.filePath, artifactsDir);
    expect(parsed).not.toBeNull();
    expect(parsed!.files).toEqual([
      { path: 'app.ts', add: 1, del: 1 },
      { path: 'notes.md', add: 2, del: 0 },
    ]);
    expect(parsed!.lines.some((line) => line === '+hello')).toBe(true);
  });

  it('publishes only the current run worktree when another task changes the same repo', () => {
    const root = makeTempDir('pegas-git-owned-');
    const repo = initTempGitRepo(root);
    const artifactsDir = join(root, 'artifacts');
    const owned = join(root, 'wt-owned');
    const sibling = join(root, 'wt-other');
    git(repo, ['worktree', 'add', '-b', 'task-owned', owned, 'main']);
    const baseline = captureGitBaseline(owned, true);
    git(repo, ['worktree', 'add', '-b', 'task-other', sibling, 'main']);
    writeFileSync(join(sibling, 'app.ts'), 'other task only\n');
    writeFileSync(join(repo, 'app.ts'), 'root dirty only\n');
    writeFileSync(join(owned, 'app.ts'), 'owned task change\n');
    writeFileSync(join(owned, '新增文件.txt'), 'owned untracked text\n');
    writeFileSync(join(root, 'private.txt'), 'outside fixture text\n');
    symlinkSync(join(root, 'private.txt'), join(owned, 'private-link.txt'));
    const artifacts = collectRunGitDiffArtifacts({
      baseline, workDir: owned, artifactsDir, taskId: 'task-owned', runId: 'run-owned', ownedWorktreeOnly: true,
    });
    expect(artifacts).toHaveLength(1);
    const diff = readParsedDiffArtifact(artifacts[0]!.filePath, artifactsDir);
    expect(diff?.lines).toContain('+owned task change');
    expect(diff?.lines).toContain('+owned untracked text');
    expect(diff?.lines).not.toContain('+outside fixture text');
    expect(diff?.lines).not.toContain('+other task only');
    expect(diff?.lines).not.toContain('+root dirty only');
    expect(collectRunGitDiffArtifacts({
      baseline, workDir: sibling, artifactsDir, taskId: 'task-owned', runId: 'run-owned', ownedWorktreeOnly: true,
    })).toEqual([]);
  });

  it('ignores inherited Git directory overrides when capturing a candidate snapshot', () => {
    const root = makeTempDir('pegas-ambient-git-');
    const repo = initTempGitRepo(root);
    const owned = join(root, 'wt-owned');
    git(repo, ['worktree', 'add', '-b', 'task-owned', owned, 'main']);
    writeFileSync(join(owned, 'app.ts'), 'only in the owned workspace\n');
    vi.stubEnv('GIT_DIR', join(repo, '.git'));
    vi.stubEnv('GIT_WORK_TREE', repo);
    try {
      const baseline = captureGitBaseline(owned, true);
      const artifactsDir = join(root, 'artifacts');
      const [artifact] = collectRunGitDiffArtifacts({
        baseline, workDir: owned, artifactsDir, taskId: 'task-owner', runId: 'run-ambient', ownedWorktreeOnly: true,
      });
      expect(artifact).toBeDefined();
      expect(readParsedDiffArtifact(artifact!.filePath, artifactsDir)?.lines).toContain('+only in the owned workspace');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses the workspace creation commit and reports a fully reverted snapshot', () => {
    const root = makeTempDir('pegas-git-snapshot-');
    const repo = initTempGitRepo(root);
    const owned = join(root, 'wt-owned');
    git(repo, ['worktree', 'add', '-b', 'task-owned', owned, 'main']);
    const creationHead = git(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(owned, '说明.txt'), 'a committed change');
    git(owned, ['add', '说明.txt']);
    git(owned, ['commit', '-m', 'change from a previous run']);
    const baseline = captureGitBaseline(owned, true, creationHead);
    const artifactsDir = join(root, 'artifacts');
    const collect = (runId: string) => {
      const [artifact] = collectRunGitDiffArtifacts({
        baseline, workDir: owned, artifactsDir, taskId: 'task-owned', runId, ownedWorktreeOnly: true,
      });
      expect(artifact).toBeDefined();
      return readParsedDiffArtifact(artifact!.filePath, artifactsDir);
    };
    expect(collect('run-rework')?.files.map((file) => file.path)).toEqual(['说明.txt']);
    rmSync(join(owned, '说明.txt'));
    const clean = collect('run-reverted');
    expect(clean).toMatchObject({ ownedSnapshot: true, files: [], truncated: false });
    expect(clean?.lines).toContain('工作区与初始提交一致。');
  });

  it('marks an oversized owned preview as incomplete alongside small untracked edits', () => {
    const root = makeTempDir('pegas-git-large-');
    const repo = initTempGitRepo(root);
    const baseline = captureGitBaseline(repo, true);
    writeFileSync(join(repo, 'app.ts'), 'large sample line\n'.repeat(600_000));
    writeFileSync(join(repo, 'small.txt'), 'small sample');
    const artifactsDir = join(root, 'artifacts');
    const [artifact] = collectRunGitDiffArtifacts({
      baseline, workDir: repo, artifactsDir, taskId: 'task-owned', runId: 'run-large', ownedWorktreeOnly: true,
    });
    const diff = readParsedDiffArtifact(artifact!.filePath, artifactsDir);
    expect(diff?.truncated).toBe(true);
    expect(diff?.lines.join('\n')).toContain('Git Diff 预览暂不可用');
    expect(diff?.lines).toContain('+small sample');
  });

  it('creates a candidate worktree from a bound project and retains its changes after failure', async () => {
    const root = makeTempDir('pegas-git-owned-e2e-');
    const repo = initTempGitRepo(root);
    git(repo, ['branch', '-m', 'trunk']);
    const config = loadConfig({ PEGAS_HOME: join(root, 'home'), PEGAS_API_TOKEN: 'workspace-test', PEGAS_V3_PI_RPC: '1' });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const projects = new ProjectRepository(tx);
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();
    const now = new Date().toISOString();
    const project = {
      id: 'proj-candidate', name: 'Candidate project', description: '',
      workspacePaths: [{ path: repo, isPrimary: true }], worktreeBootstrapCmd: 'touch bootstrap-ran',
      defaultExecutor: 'pi', mergePolicy: 'manual' as const, allowedConnectionIds: [],
      archivedAt: null, createdAt: now, updatedAt: now,
    };
    projects.upsert(project);
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\ntouch hook-ran\n', { mode: 0o700 });
    const conditional = join(root, 'branch-only.conf');
    writeFileSync(conditional, '[filter "fixture"]\n  smudge = touch filter-ran; cat\n  clean = touch clean-ran; cat\n');
    git(repo, ['config', 'includeIf.onbranch:pegas/**.path', conditional]);
    writeFileSync(join(repo, '.gitattributes'), 'app.ts filter=fixture\n');
    git(repo, ['add', '.gitattributes']);
    git(repo, ['commit', '-m', 'use a fixture checkout filter']);
    const release = Promise.withResolvers<void>();
    const worktreeCreated = Promise.withResolvers<string>();
    const finishCreation = Promise.withResolvers<void>();
    const changed = new Map<string, number>();
    executors.register({
      id: 'pi',
      async healthCheck() { return { ok: true }; },
      async startRun(request) {
        return {
          pgid: process.pid,
          async *events() {
            const version = changed.size + 42;
            writeFileSync(join(request.workingDirectory, 'app.ts'), `export const version = ${version};\n`);
            changed.set(request.taskId, version);
            await release.promise;
            if (version === 42) yield { type: 'failed', error: 'The fixture check failed.' };
            else yield { type: 'completed', summary: 'The fixture check passed.' };
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {},
        };
      },
    });
    const worktrees = new WorktreeManager(config.worktreesDir);
    const manager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      workspace: { worktrees },
      control: { sse },
    });
    const { server } = createApiServer({ config, tx, projects, tasks, ops, executors, runManager: manager, sse });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
      const create = async (instruction: string) => {
        const response = await fetch(`${base}/v1/messages`, {
          method: 'POST', headers, body: JSON.stringify({ mode: 'task', text: `@Candidate project ${instruction}` }),
        });
        expect(response.status).toBe(201);
        const { task } = await response.json() as { task: { id: string; projectId: string } };
        expect(task.projectId).toBe('proj-candidate');
        return task.id;
      };
      const first = await create('update the first sample');
      const second = await create('update the second sample');
      await vi.waitFor(() => expect(changed.size).toBe(2));
      release.resolve();
      for (const taskId of [first, second]) {
        const version = changed.get(taskId);
        await vi.waitFor(() => expect(tasks.getTask(taskId)?.status).toBe(version === 42 ? 'failed' : 'completed'));
        const [run] = tasks.listRunsByTask(taskId);
        const worktree = run?.worktreePath;
        expect(worktree).toBeTruthy();
        expect(worktree).not.toBe(repo);
        for (const name of ['hook-ran', 'filter-ran', 'clean-ran', 'bootstrap-ran']) expect(existsSync(join(worktree!, name))).toBe(false);
        expect(git(worktree!, ['rev-parse', 'HEAD'])).toBe(git(repo, ['rev-parse', 'trunk']));
        const detail = await fetch(`${base}/v1/tasks/${taskId}`, { headers }).then((result) => result.json());
        expect(detail.artifacts).toHaveLength(1);
        expect(detail.artifacts[0].diff.lines).toContain(`+export const version = ${version};`);
        expect(detail.artifacts[0].diff.lines).not.toContain(`+export const version = ${version === 42 ? 43 : 42};`);
      }
      expect(tasks.listRunsByTask(first)[0]?.worktreePath).not.toBe(tasks.listRunsByTask(second)[0]?.worktreePath);
      expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe('export const version = 1;\n');

      const replacementRoot = join(root, 'replacement');
      const replacementRepo = initTempGitRepo(replacementRoot);
      const createWorktree = worktrees.create.bind(worktrees);
      vi.spyOn(worktrees, 'create').mockImplementationOnce(async (params) => {
        const created = await createWorktree(params);
        worktreeCreated.resolve(created.worktreePath);
        await finishCreation.promise;
        return created;
      });
      const stale = await create('update after a project remap');
      const originalWorkspace = await worktreeCreated.promise;
      projects.upsert({ ...project, workspacePaths: [{ path: replacementRepo, isPrimary: true }] });
      finishCreation.resolve();
      await vi.waitFor(() => expect(tasks.getTask(stale)?.status).toBe('failed'));
      expect(changed.has(stale)).toBe(false);
      expect(tasks.listRunsByTask(stale)[0]?.worktreePath).toBe(realpathSync(originalWorkspace));
      expect(tasks.listRunsByTask(stale)[0]?.errorMessage).toContain('事项工作区在派发前已变化');
    } finally {
      finishCreation.resolve();
      release.resolve();
      await vi.waitFor(() => expect(manager.activeCount()).toBe(0));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
    }
  });

  it.each(['retain', 'replace', 'rebind', 'cancel'] as const)('checks original workspace on continuation after restart (%s)', async (scenario) => {
    const root = makeTempDir('pegas-workspace-resume-');
    const repo = initTempGitRepo(root);
    const config = loadConfig({ PEGAS_HOME: join(root, 'home'), PEGAS_API_TOKEN: 'resume-fixture', PEGAS_V3_PI_RPC: '1' });
    const starts: string[] = [];
    const openService = async (park: boolean) => {
      const tx = new TransactionManager(config.dbPath);
      const tasks = new TaskRepository(tx, new PrivacyMasker());
      const projects = new ProjectRepository(tx);
      const ops = new OpsRepository(tx);
      const sse = new SseHub();
      const executors = new ExecutorRegistry();
      const manager = new RunManager({
        stores: { projects, tasks, ops },
        runtime: { config, executors },
        workspace: { worktrees: new WorktreeManager(config.worktreesDir) },
        control: { sse },
      });
      executors.register({
        id: 'pi',
        async healthCheck() { return { ok: true }; },
        async startRun(request) {
          starts.push(request.workingDirectory);
          return {
            pgid: process.pid,
            async *events() {
              if (park) {
                writeFileSync(join(request.workingDirectory, 'draft.txt'), 'retain this edit');
                yield { type: 'approval_needed', approvalId: 'apr-workspace-fixture', actionKind: 'shell_exec', summary: 'Check draft', payloadPreview: 'Check the local fixture only' };
              } else {
                expect(readFileSync(join(request.workingDirectory, 'draft.txt'), 'utf8')).toBe('retain this edit');
                yield { type: 'completed', summary: 'Resumed test fixture.' };
              }
            },
            async steer() {},
            async resolveApproval() {},
            async cancel() {},
          };
        },
      });
      const { server } = createApiServer({ config, tx, projects, tasks, ops, executors, runManager: manager, sse });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return {
        projects, tasks, ops,
        post: (path: string, body: unknown) => fetch(base + path, {
          method: 'POST', headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
        }),
        async close() {
          await vi.waitFor(() => expect(manager.activeCount()).toBe(0));
          await new Promise<void>((resolve) => server.close(() => resolve()));
          tx.close();
        },
      };
    };
    const first = await openService(true);
    const now = new Date().toISOString();
    const project = {
      id: 'proj-original', name: 'Fixture project', description: '', workspacePaths: [{ path: repo, isPrimary: true }],
      worktreeBootstrapCmd: null, defaultExecutor: 'pi', mergePolicy: 'manual' as const, allowedConnectionIds: [],
      archivedAt: null, createdAt: now, updatedAt: now,
    };
    let taskId: string;
    try {
      first.projects.upsert(project);
      const created = await first.post('/v1/messages', { mode: 'task', text: '@Fixture project prepare draft' });
      expect(created.status).toBe(201);
      taskId = (await created.json()).task.id;
      await vi.waitFor(() => expect(first.tasks.getTask(taskId)?.status).toBe('waiting_approval'));
    } finally {
      await first.close();
    }
    const [original] = starts;
    expect(original).toBeTruthy();
    const second = await openService(false);
    try {
      if (scenario === 'replace') {
        renameSync(original!, join(root, 'original-worktree'));
        symlinkSync(join(root, 'original-worktree'), original!);
      }
      if (scenario === 'rebind') {
        second.projects.upsert({ ...project, id: 'proj-alias', name: 'Alias project' });
        second.tasks.updateTaskWorkspace(taskId!, { projectId: 'proj-alias', workspaceMode: { kind: 'none' } });
      }
      let response: Response;
      if (scenario === 'cancel') {
        const cancellation = await second.post(`/v1/tasks/${taskId!}/cancel`, {});
        expect(cancellation.status).toBe(200);
        expect(second.tasks.getTask(taskId!)?.status).toBe('cancelled');
        response = await second.post('/v1/messages', { mode: 'task', text: `#${taskId!} finish the draft` });
      } else {
        const digest = getApprovalLock(second.ops, 'apr-workspace-fixture')?.sha256;
        expect(digest).toBeTruthy();
        response = await second.post('/v1/approvals/apr-workspace-fixture/resolve', {
          decision: 'approved', expectedPayloadSha256: digest,
        });
      }
      expect(response.status).toBe(200);
      const keptWorkspace = scenario === 'retain' || scenario === 'cancel';
      await vi.waitFor(() => expect(second.tasks.getTask(taskId!)?.status).toBe(keptWorkspace ? 'completed' : 'failed'));
      if (keptWorkspace) {
        expect(starts).toEqual([original, original]);
      } else {
        expect(starts).toEqual([original]);
        const runId = second.tasks.getTask(taskId!)?.activeRunId;
        expect(second.tasks.getRun(runId!)?.errorMessage).toMatch(/工作目录归属已变化/);
      }
    } finally {
      await second.close();
    }
  });

  it('safely skips non-git directories and rejects path traversal when reading diff artifacts', () => {
    const root = makeTempDir('pegas-git-nongit-');
    const plainDir = join(root, 'plain');
    const artifactsDir = join(root, 'artifacts');
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(artifactsDir, { recursive: true });

    const baseline = captureGitBaseline(plainDir);
    expect(baseline).toBeNull();
    expect(
      collectRunGitDiffArtifacts({
        baseline,
        workDir: plainDir,
        artifactsDir,
        taskId: 'task-plain',
        runId: 'run-plain',
      }),
    ).toEqual([]);

    const outsideFile = join(root, 'secret.diff');
    writeFileSync(outsideFile, 'diff --git a/a b/a\n+secret\n', 'utf-8');
    expect(readParsedDiffArtifact(outsideFile, artifactsDir)).toBeNull();
  });

  it('persists diff artifacts on RunManager completion and serves parsed diff in GET /v1/tasks/:id', async () => {
    const root = makeTempDir('pegas-git-e2e-');
    const home = join(root, 'home');
    const repoDir = initTempGitRepo(root);
    const agentWt = join(root, 'wt-e2e-fix');
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'diff-e2e-token' });
    const tx = new TransactionManager(config.dbPath);
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();

    const now = new Date().toISOString();
    projects.upsert({
      id: 'proj-pegas',
      name: 'pegas',
      description: 'Pegas repo',
      workspacePaths: [{ path: repoDir, isPrimary: true }],
      worktreeBootstrapCmd: null,
      defaultExecutor: 'mock-wt',
      mergePolicy: 'manual',
      allowedConnectionIds: [],
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    executors.register({
      id: 'mock-wt',
      async healthCheck() {
        return { ok: true };
      },
      async startRun(req) {
        return {
          pgid: null,
          async *events() {
            git(req.workingDirectory, ['worktree', 'add', '-b', 'fix/agent-pr', agentWt, 'main']);
            writeFileSync(join(agentWt, 'app.ts'), 'export const version = 42;\n', 'utf-8');
            git(agentWt, ['add', 'app.ts']);
            git(agentWt, ['commit', '-m', 'fix: update version to 42']);
            yield { type: 'completed', summary: '已完成修复并提交到 fix/agent-pr。' };
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {},
        };
      },
    });

    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });
    const { server } = createApiServer({ config, tx, projects, tasks, ops, executors, runManager, sse });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const task = {
        id: 'task-e2e-diff',
        projectId: 'proj-pegas',
        title: '修复 bug 并提交到独立 worktree',
        intent: '修复 bug',
        clarifiedGoal: '修复 bug',
        status: 'running' as const,
        executorId: 'mock-wt',
        workerProfile: 'general',
        executionMode: 'standard' as const,
        workspaceMode: { kind: 'directory' as const, targetPath: repoDir },
        sourceChannel: 'web' as const,
        upstreamTaskIds: [],
        activeRunId: 'run-e2e-1',
        reopenedCount: 0,
        mergedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      tasks.insertTask(task);
      await runManager.startRun(task, 'run-e2e-1');

      await vi.waitFor(() => {
        expect(tasks.getTask(task.id)?.status).toBe('completed');
      });

      const res = await fetch(`${base}/v1/tasks/${task.id}`, {
        headers: { authorization: `Bearer ${config.apiToken}` },
      });
      expect(res.status).toBe(200);
      const payload = (await res.json()) as {
        artifacts: Array<{
          id: string;
          kind: string;
          title: string;
          diff?: { branch?: string; files: Array<{ path: string; add: number; del: number }>; lines: string[] };
        }>;
      };

      expect(payload.artifacts).toHaveLength(1);
      expect(payload.artifacts[0]!.kind).toBe('diff');
      expect(payload.artifacts[0]!.diff?.branch).toBe('fix/agent-pr');
      expect(payload.artifacts[0]!.diff?.files).toEqual([{ path: 'app.ts', add: 1, del: 1 }]);
      expect(payload.artifacts[0]!.diff?.lines.some((line) => line === '+export const version = 42;')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
    }
  });
});
