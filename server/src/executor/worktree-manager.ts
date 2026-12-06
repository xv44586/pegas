import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveToolPath } from '../bridge/shell-path.js';
import { controlledGitArgs, controlledGitEnv, readLocalGit } from './controlled-git.js';

const execFileAsync = promisify(execFile);

export async function prepareOfflinePnpmDeps(
  worktreePath: string,
  runner: (file: string, args: string[], opts: { cwd: string; timeout: number; env: NodeJS.ProcessEnv }) => Promise<unknown> = execFileAsync,
): Promise<boolean> {
  if (
    !existsSync(join(worktreePath, 'package.json'))
    || !existsSync(join(worktreePath, 'pnpm-lock.yaml'))
    || existsSync(join(worktreePath, 'node_modules'))
  ) {
    return false;
  }
  const bin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  await runner(bin, ['install', '--frozen-lockfile', '--offline', '--ignore-scripts'], {
    cwd: worktreePath,
    timeout: 15_000,
    env: { ...process.env, PATH: resolveToolPath() },
  });
  return true;
}

async function defaultPrepareOfflinePnpmDeps(worktreePath: string): Promise<void> {
  await prepareOfflinePnpmDeps(worktreePath);
}

export class WorktreeManager {
  readonly #creating = new Set<string>();
  readonly #mergeLocks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly worktreesDir: string,
    private readonly prepareOfflineDeps: (worktreePath: string) => Promise<void> = defaultPrepareOfflinePnpmDeps,
  ) {
    mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
  }

  async create(params: { repoPath: string; taskId: string; runId: string; baseBranch: string; bootstrapCmd?: string | null; controlledCheckout?: boolean }): Promise<{
    worktreePath: string;
    branchName: string;
  }> {
    const branchName = `pegas/${params.taskId}-${params.runId}`;
    const worktreePath = join(this.worktreesDir, `${params.taskId}-${params.runId}`);
    if (this.#creating.has(worktreePath) || lstatSync(worktreePath, { throwIfNoEntry: false })) {
      throw new Error(`Worktree path is already in use: ${worktreePath}`);
    }
    this.#creating.add(worktreePath);
    try {
      const options = params.controlledCheckout ? { env: controlledGitEnv() } : {};
      const branchRef = `refs/heads/${branchName}`;
      const [{ stdout: head }, { stdout: refs }] = await Promise.all([
        execFileAsync('git', ['-C', params.repoPath, 'rev-parse', '--verify', '--end-of-options', `${params.baseBranch}^{commit}`], options),
        execFileAsync('git', ['-C', params.repoPath, 'for-each-ref', '--format=%(refname)', branchRef], options),
      ]);
      if (refs.split('\n').includes(branchRef)) throw new Error(`Worktree branch already exists: ${branchName}`);
      // A linked worktree has a .git file, so this absolute hooks path cannot contain hooks.
      const hooksPath = join(worktreePath, '.git', 'hooks');
      try {
        if (params.controlledCheckout) {
          const repoArgs = controlledGitArgs(params.repoPath, hooksPath);
          await execFileAsync('git', [...repoArgs, 'worktree', 'add', '--no-checkout', '-b', branchName, worktreePath, head.trim()], options);
          // Conditional Git config can differ by path and branch in the new worktree.
          const args = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
          const top = readLocalGit(worktreePath, ['rev-parse', '--show-toplevel']).trim();
          if (!top || realpathSync(top) !== realpathSync(worktreePath) || !lstatSync(join(worktreePath, '.git')).isFile()
            || realpathSync(readLocalGit(worktreePath, args).trim()) !== realpathSync(readLocalGit(params.repoPath, args).trim())) {
            throw new Error('The new worktree does not match the selected repository.');
          }
          const worktreeArgs = controlledGitArgs(worktreePath, hooksPath);
          await execFileAsync('git', [...worktreeArgs, 'reset', '--hard', '--no-recurse-submodules', head.trim()], options);
        } else {
          await execFileAsync('git', ['-C', params.repoPath, 'worktree', 'add', '-b', branchName, worktreePath, head.trim()]);
        }
        if (!params.controlledCheckout && params.bootstrapCmd) {
          await execFileAsync('/bin/sh', ['-c', params.bootstrapCmd], {
            cwd: worktreePath,
            env: { ...process.env, PEGAS_REPO_ROOT: params.repoPath, PEGAS_WORKTREE_PATH: worktreePath },
          });
        }
      } catch (err) {
        if (lstatSync(worktreePath, { throwIfNoEntry: false })) {
          const removed = await this.#rollbackEmptyCreation(params.repoPath, worktreePath, branchName, head, params.controlledCheckout ? hooksPath : undefined)
            .catch(() => false);
          if (!removed) throw new Error(`Worktree setup failed. Workspace retained at ${worktreePath}.`, { cause: err });
        }
        throw err;
      }
      if (params.controlledCheckout) {
        await this.prepareOfflineDeps(worktreePath).catch(() => {
          // Best-effort offline dependency linking; never block worktree creation.
        });
      }
      return { worktreePath, branchName };
    } finally {
      this.#creating.delete(worktreePath);
    }
  }

  // Serialized per-repo merge lock: rebase -> re-test -> fast-forward merge
  async mergeSerialized(params: {
    repoPath: string;
    worktreePath: string;
    branchName: string;
    baseBranch: string;
    testCmd?: string;
  }): Promise<{ ok: boolean; reason?: string }> {
    const prev = this.#mergeLocks.get(params.repoPath) ?? Promise.resolve();
    const next = prev.then(async () => {
      try {
        await execFileAsync('git', ['-C', params.worktreePath, 'rebase', params.baseBranch]);
        if (params.testCmd) {
          await execFileAsync('/bin/sh', ['-c', params.testCmd], { cwd: params.worktreePath });
        }
        await execFileAsync('git', ['-C', params.repoPath, 'merge', '--ff-only', params.branchName]);
        return { ok: true };
      } catch (err) {
        try {
          await execFileAsync('git', ['-C', params.worktreePath, 'rebase', '--abort']);
        } catch {
          // Not in rebase
        }
        return { ok: false, reason: err instanceof Error ? err.message : 'Merge conflict or test failure' };
      }
    });
    this.#mergeLocks.set(params.repoPath, next.catch(() => undefined)); // Release lock chain regardless of merge failure
    return next;
  }

  async #rollbackEmptyCreation(repoPath: string, worktreePath: string, branchName: string, initialHead: string, hooksPath?: string): Promise<boolean> {
    const worktreeArgs = hooksPath ? controlledGitArgs(worktreePath, hooksPath) : ['-C', worktreePath];
    const repoArgs = hooksPath ? controlledGitArgs(repoPath, hooksPath) : ['-C', repoPath];
    const options = hooksPath ? { env: controlledGitEnv() } : {};
    const [{ stdout: head }, { stdout: changes }, { stdout: currentBranch }] = await Promise.all([
      execFileAsync('git', [...worktreeArgs, 'rev-parse', 'HEAD'], options),
      execFileAsync('git', [...worktreeArgs, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching'], options),
      execFileAsync('git', [...worktreeArgs, 'symbolic-ref', '--short', 'HEAD'], options),
    ]);
    if (head !== initialHead || changes.trim() || currentBranch.trim() !== branchName) return false;
    await execFileAsync('git', [...repoArgs, 'worktree', 'remove', worktreePath], options);
    await execFileAsync('git', [...repoArgs, 'branch', '-d', branchName], options).catch(() => undefined);
    return true;
  }
}
