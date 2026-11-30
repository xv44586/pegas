import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export class WorktreeManager {
  readonly #mergeLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly worktreesDir: string) {
    mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
  }

  create(params: { repoPath: string; taskId: string; runId: string; baseBranch: string; bootstrapCmd?: string | null }): {
    worktreePath: string;
    branchName: string;
  } {
    const branchName = `pegas/${params.taskId}-${params.runId}`;
    const worktreePath = join(this.worktreesDir, `${params.taskId}-${params.runId}`);
    execFileSync('git', ['-C', params.repoPath, 'worktree', 'add', '-b', branchName, worktreePath, params.baseBranch], {
      stdio: 'pipe',
    });
    if (params.bootstrapCmd) {
      execFileSync('/bin/sh', ['-c', params.bootstrapCmd], {
        cwd: worktreePath,
        env: { ...process.env, PEGAS_REPO_ROOT: params.repoPath, PEGAS_WORKTREE_PATH: worktreePath },
        stdio: 'pipe',
      });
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
    const next = prev.then(() => {
      try {
        execFileSync('git', ['-C', params.worktreePath, 'rebase', params.baseBranch], { stdio: 'pipe' });
        if (params.testCmd) {
          execFileSync('/bin/sh', ['-c', params.testCmd], { cwd: params.worktreePath, stdio: 'pipe' });
        }
        execFileSync('git', ['-C', params.repoPath, 'merge', '--ff-only', params.branchName], { stdio: 'pipe' });
        return { ok: true };
      } catch (err) {
        try {
          execFileSync('git', ['-C', params.worktreePath, 'rebase', '--abort'], { stdio: 'pipe' });
        } catch {
          // Not in rebase
        }
        return { ok: false, reason: err instanceof Error ? err.message : 'Merge conflict or test failure' };
      }
    });
    this.#mergeLocks.set(params.repoPath, next.catch(() => undefined));
    return next;
  }

  cleanup(repoPath: string, worktreePath: string): void {
    if (!existsSync(worktreePath)) return;
    execFileSync('git', ['-C', repoPath, 'worktree', 'remove', '--force', worktreePath], { stdio: 'pipe' });
    execFileSync('git', ['-C', repoPath, 'worktree', 'prune'], { stdio: 'pipe' });
  }
}
