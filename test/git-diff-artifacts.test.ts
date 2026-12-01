import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import {
  captureGitBaseline,
  collectRunGitDiffArtifacts,
  readParsedDiffArtifact,
} from '../server/src/executor/git-diff-collector.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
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

    const runManager = new RunManager(config, projects, tasks, ops, executors, sse);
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
