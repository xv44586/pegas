import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class WorktreeManager {
  readonly #creating = new Set<string>();
  readonly #mergeLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly worktreesDir: string) {
    mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
  }

  async create(params: { repoPath: string; taskId: string; runId: string; baseBranch: string; bootstrapCmd?: string | null }): Promise<{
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
      const branchRef = `refs/heads/${branchName}`;
      const [{ stdout: head }, { stdout: refs }] = await Promise.all([
        execFileAsync('git', ['-C', params.repoPath, 'rev-parse', '--verify', '--end-of-options', `${params.baseBranch}^{commit}`]),
        execFileAsync('git', ['-C', params.repoPath, 'for-each-ref', '--format=%(refname)', branchRef]),
      ]);
      if (refs.split('\n').includes(branchRef)) throw new Error(`Worktree branch already exists: ${branchName}`);
      try {
        await execFileAsync('git', ['-C', params.repoPath, 'worktree', 'add', '-b', branchName, worktreePath, head.trim()]);
        if (params.bootstrapCmd) {
          await execFileAsync('/bin/sh', ['-c', params.bootstrapCmd], {
            cwd: worktreePath,
            env: { ...process.env, PEGAS_REPO_ROOT: params.repoPath, PEGAS_WORKTREE_PATH: worktreePath },
          });
        }
      } catch (err) {
        if (lstatSync(worktreePath, { throwIfNoEntry: false })) {
          const removed = await this.#rollbackEmptyCreation(params.repoPath, worktreePath, branchName, head)
            .catch(() => false);
          if (!removed) throw new Error(`Worktree setup failed. Workspace retained at ${worktreePath}.`, { cause: err });
        }
        throw err;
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

  async #rollbackEmptyCreation(repoPath: string, worktreePath: string, branchName: string, initialHead: string): Promise<boolean> {
    const [{ stdout: head }, { stdout: changes }, { stdout: currentBranch }] = await Promise.all([
      execFileAsync('git', ['-C', worktreePath, 'rev-parse', 'HEAD']),
      execFileAsync('git', ['-C', worktreePath, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching']),
      execFileAsync('git', ['-C', worktreePath, 'symbolic-ref', '--short', 'HEAD']),
    ]);
    if (head !== initialHead || changes.trim() || currentBranch.trim() !== branchName) return false;
    await execFileAsync('git', ['-C', repoPath, 'worktree', 'remove', worktreePath]);
    await execFileAsync('git', ['-C', repoPath, 'branch', '-d', branchName]).catch(() => undefined);
    return true;
  }
}
