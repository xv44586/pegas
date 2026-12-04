import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class WorktreeManager {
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
    await execFileAsync('git', ['-C', params.repoPath, 'worktree', 'add', '-b', branchName, worktreePath, params.baseBranch]);
    if (params.bootstrapCmd) {
      try {
        await execFileAsync('/bin/sh', ['-c', params.bootstrapCmd], {
          cwd: worktreePath,
          env: { ...process.env, PEGAS_REPO_ROOT: params.repoPath, PEGAS_WORKTREE_PATH: worktreePath },
        });
      } catch (err) {
        await this.cleanup(params.repoPath, worktreePath, branchName).catch((cleanupErr: unknown) => {
          console.warn(`[pegas-worktree] rollback cleanup failed for ${worktreePath}:`, cleanupErr);
        });
        throw err;
      }
    }
    return { worktreePath, branchName };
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

  async cleanup(repoPath: string, worktreePath: string, branchName?: string | null): Promise<void> {
    const hasRepo = Boolean(repoPath && existsSync(join(repoPath, '.git')));
    if (existsSync(worktreePath)) {
      if (hasRepo) {
        try {
          await execFileAsync('git', ['-C', repoPath, 'worktree', 'remove', '--force', worktreePath]);
        } catch {
          // Fallback to direct removal if git metadata is stale or detached
          if (this.#isManagedWorktreePath(worktreePath)) {
            await rm(worktreePath, { recursive: true, force: true });
          }
        }
        try {
          await execFileAsync('git', ['-C', repoPath, 'worktree', 'prune']);
        } catch {
          // Ignore prune errors if repo was concurrently modified
        }
      } else if (this.#isManagedWorktreePath(worktreePath)) {
        await rm(worktreePath, { recursive: true, force: true });
      }
    }
    if (branchName && hasRepo) {
      try {
        await execFileAsync('git', ['-C', repoPath, 'branch', '-D', branchName]);
      } catch {
        // Branch may already be deleted or not created yet
      }
    }
  }

  #isManagedWorktreePath(targetPath: string): boolean {
    const base = resolve(this.worktreesDir);
    const resolved = resolve(targetPath);
    return resolved.startsWith(`${base}${sep}`);
  }
}
