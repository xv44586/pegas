import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Project, Task } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import { protectedWorkspacePath } from '../domain/protected-workspace-path.js';
import { readLocalGit } from './controlled-git.js';
import { expandHome } from './run-manager-helpers.js';

export interface WorkspaceSource {
  path: string;
  gitCommonDir: string | null;
  identity: string;
}

export function directoryIdentity(path: string): string {
  const stat = statSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error('事项工作目录不可用，请重新选择。');
  return `${stat.dev}:${stat.ino}`;
}

export function selectedPath(task: Task, project: Project | null): string | undefined {
  if (task.workspaceMode.kind === 'git_worktree') return task.workspaceMode.repoPath;
  if (task.workspaceMode.kind === 'directory') return task.workspaceMode.targetPath;
  return project?.workspacePaths.find((w) => w.isPrimary)?.path;
}

export function getCandidateSource(task: Task, project: Project | null, root: string, homeDir: string): WorkspaceSource {
  if (task.projectId && (!project || project.archivedAt)) throw new Error('事项项目不可用，请重新选择。');
  const selected = selectedPath(task, project);
  if (!selected && task.projectId) throw new Error('事项项目没有主工作目录，请重新选择。');
  if (!selected) {
    const directory = join(realpathSync(root), 'standalone', createHash('sha256').update(task.id).digest('hex'));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = realpathSync(directory);
    if (path !== directory) {
      throw new Error('独立事项工作目录不可用。');
    }
    return { path, gitCommonDir: null, identity: directoryIdentity(path) };
  }
  const denied = () => new HttpError(403, 'workspace_path_denied', '事项工作目录与受保护的路径重叠，请在项目设置中更换目录。');
  try {
    const requested = expandHome(selected);
    const canonical = realpathSync(requested);
    if (protectedProjectRoot(requested, canonical, homeDir)) throw denied();
    const identity = directoryIdentity(canonical);
    // Recognize a configured Git root via its repository marker, including linked worktrees.
    if (!existsSync(join(canonical, '.git')) && task.workspaceMode.kind !== 'git_worktree') {
      for (let parent = dirname(canonical); parent !== dirname(parent); parent = dirname(parent)) {
        if (existsSync(join(parent, '.git'))) throw new Error('请选择 Git 仓库根目录。');
      }
      return { path: canonical, gitCommonDir: null, identity };
    }
    const top = readLocalGit(canonical, ['rev-parse', '--show-toplevel']).trim();
    if (!top || realpathSync(top) !== canonical) throw new Error('请选择 Git 仓库根目录。');
    const common = readLocalGit(canonical, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    const gitCommonDir = realpathSync(common);
    const repositoryRoot = (path: string) => basename(path) === '.git' ? dirname(path) : path;
    if (protectedProjectRoot(repositoryRoot(common), repositoryRoot(gitCommonDir), homeDir)) throw denied();
    return { path: canonical, gitCommonDir, identity: directoryIdentity(gitCommonDir) };
  } catch (error) {
    if (error instanceof HttpError || (error instanceof Error && error.message === '请选择 Git 仓库根目录。')) throw error;
    throw new Error('事项工作目录不可用，请重新选择。', { cause: error });
  }
}

export function matchesSource(left: WorkspaceSource, right: WorkspaceSource): boolean {
  return left.path === right.path && left.gitCommonDir === right.gitCommonDir && left.identity === right.identity;
}

export function protectedProjectRoot(raw: string, root: string, homeDir: string): boolean {
  const data = realpathSync(homeDir);
  const contains = (parent: string, path: string) => {
    const child = process.platform === 'linux' ? relative(parent, path) : relative(parent.toLowerCase(), path.toLowerCase());
    return child === '' || (!child.startsWith(`..${sep}`) && child !== '..' && !isAbsolute(child));
  };
  const system = ['/etc', '/private/etc', '/System', '/usr', '/proc', '/sys', '/dev', '/private/var/db'];
  if (process.platform === 'darwin') {
    for (const library of ['/Library', join(homedir(), 'Library')]) {
      system.push(library);
      if (existsSync(library)) system.push(realpathSync(library));
    }
  }
  return root === dirname(root) || contains(data, root) || contains(root, data)
    || protectedWorkspacePath(raw.split(sep)) || protectedWorkspacePath(root.split(sep))
    || system.some((path) => [raw, root].some((candidate) => contains(path, candidate) || contains(candidate, path)));
}

export interface DiskBinding {
  workDir: string;
  branchName: string | null;
  identity: string;
  source: WorkspaceSource;
}

export function bindingMatchesDisk(binding: DiskBinding, root: string): boolean {
  const { workDir, branchName, source } = binding;
  try {
    if (realpathSync(workDir) !== workDir || directoryIdentity(workDir) !== binding.identity) return false;
    if (!branchName) return workDir === source.path && !source.gitCommonDir;
    if (!source.gitCommonDir || dirname(workDir) !== realpathSync(root)) return false;
    const top = readLocalGit(workDir, ['rev-parse', '--show-toplevel']).trim();
    const common = readLocalGit(workDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    const branch = readLocalGit(workDir, ['symbolic-ref', '--short', 'HEAD']).trim();
    return Boolean(top && common && realpathSync(top) === workDir && realpathSync(common) === source.gitCommonDir && branch === branchName);
  } catch {
    return false;
  }
}
