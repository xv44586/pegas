import { join } from 'node:path';
import { TransactionManager } from '../storage/db.js';
import { readOwnedScope } from '../executor/git-diff-collector.js';
import { openWorkspaceInEditor } from './open-workspace-editor.js';
import { readLocalGit } from '../executor/controlled-git.js';
import { createHash } from 'node:crypto';
import type { ServerDeps } from './server.js';
import { bindingMatchesDisk, getCandidateSource, matchesSource, type DiskBinding } from '../executor/run-workspace-source.js';
import { manifestKey, undoDelivery, undoKey, verifyDelivery, type Manifest } from '../executor/delivery-manifest.js';
import { githubRepo, publishDeliveryPR } from '../executor/delivery-pr.js';
import { HttpError } from '../domain/errors.js';
import { runWorkspacePolicy } from '../domain/workspace-policy.js';
import { taskExternalTaintKey } from '../mcp/external-mcp-run.js';
// SQLite releases this OS-backed advisory lock even when the service exits halfway through a write.
// The recovery journal commits independently in the main database before each filesystem operation.
async function exclusive<T>(dir: string, root: string, fn: () => T | Promise<T>) {
  const path = join(dir, 'delivery-lock-' + createHash('sha256').update(root).digest('hex') + '.sqlite');
  return TransactionManager.withWorkspaceLock(path, fn, () => new HttpError(409, 'workspace_busy', '工作区正在处理交付操作。'));
}
export async function deliveryAction(deps: ServerDeps, taskId: string, runId: string, action: string, body: Record<string, unknown>) {
  const { ops, tasks, config } = deps;
  if (!ops || !config.piRpcBinary) throw new HttpError(404, 'unsupported', '当前运行环境不支持交付操作。');
  const task = tasks.getTask(taskId);
  const run = tasks.getRun(runId);
  const m = ops.getKv<Manifest>(manifestKey(runId));
  const binding = ops.getKv<DiskBinding & { taskId: string; projectId: string | null }>('run.workspace.' + runId);
  if (!m || !task || run?.taskId !== taskId || !binding?.branchName || binding.taskId !== task.id || binding.workDir !== m.root) {
    throw new HttpError(409, 'preview_only', '此轮仅保留历史补丁。');
  }
  const authorize = () => {
    const current = tasks.getTask(taskId);
    if (!current || current.activeRunId !== runId || tasks.getSuccessfulDeliveryRunId(current) !== runId || current.mergedAt
      || deps.emergencyStop?.paused || current.projectId !== binding.projectId || !bindingMatchesDisk(binding, config.worktreesDir)
      || readOwnedScope(m.root) !== m.scope || !matchesSource(binding.source, getCandidateSource(current, current.projectId ? deps.projects.getById(current.projectId) : null, config.worktreesDir, config.homeDir))) {
      throw new HttpError(409, 'delivery_changed', '交付或工作区已变化，请重新打开当前交付。');
    }
  };
  authorize();
  let repo: string | undefined;
  try { repo = githubRepo(binding.source.path); } catch { /* Local repositories may have no origin. */ }
  let base = task.workspaceMode.kind === 'git_worktree' ? task.workspaceMode.baseBranch : undefined;
  if (!base && repo) {
    try { base = readLocalGit(binding.source.path, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim().replace(/^origin\//, ''); }
    catch { try { base = readLocalGit(binding.source.path, ['symbolic-ref', '--short', 'HEAD']).trim(); } catch { /* Detached source. */ } }
  }
  const target = repo && base ? repo + ' → ' + base : null;
  const digest = createHash('sha256').update(JSON.stringify([m.digest, target])).digest('hex');
  const journal = ops.getKv<{ state: string }>(undoKey(m));
  const canWrite = () => deps.settings?.getStored().approvalPolicy !== 'read_only' && runWorkspacePolicy(ops, runId) !== 'read_only';
  if (action === 'preview') return { runId, digest, paths: m.changes.map(c => c.path), root: m.root, target,
    writable: canWrite(), undone: journal?.state === 'undone', canPublish: Boolean(target && !ops.getKv(taskExternalTaintKey(task.id))) };
  if (action === 'editor' && body.digest === digest) {
    await openWorkspaceInEditor(m.root);
    return { ok: true };
  }
  if (body.digest !== digest || !canWrite()) throw new HttpError(409, 'delivery_changed', '交付范围或权限已变化。');
  if (action === 'undo') return exclusive(config.tmpDir, m.root, () => {
    undoDelivery(ops, m, authorize);
    return { ok: true };
  });
  if (action !== 'pr' || !repo || !base || (journal && journal.state !== 'restored')) throw new HttpError(409, 'pr_unavailable', '请先配置 GitHub origin 和目标分支。');
  const allowPublish = () => {
    authorize();
    if (!canWrite() || ops.getKv(taskExternalTaintKey(task.id)) || githubRepo(binding.source.path) !== repo) throw new HttpError(409, 'changed', '发布范围或权限已变化。');
    verifyDelivery(m);
  };
  allowPublish();
  return exclusive(config.tmpDir, m.root, async () => ({ url: await publishDeliveryPR(ops, m, repo, base, allowPublish) }));
}
