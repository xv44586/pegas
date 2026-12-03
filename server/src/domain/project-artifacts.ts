import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ProjectArtifactInputSchema, ProjectArtifactMetadataSchema, type ProjectArtifactInput, type ProjectArtifactMetadata } from '@pegas/contracts';
import type { ArtifactRow } from '../storage/repositories/task-repo.js';
import { HttpError } from './errors.js';

export const PROJECT_ARTIFACT_INSTRUCTION = [
  'When delivering a Git project as a result, include a normal user-facing summary and append this metadata block at the very end.',
  'List only actual repository roots you are delivering that are in your working directory or explicitly approved for this run. Omit the block for other tasks.',
  '```pegas-project-artifacts',
  '[{"path":"/absolute/path/to/repository","title":"Project name"}]',
  '```',
].join('\n');

export const MAX_PROJECT_ARTIFACTS = 8;

export function parseProjectDelivery(summary: string): { markdown: string; projects: unknown[] } {
  const start = summary.lastIndexOf('```pegas-project-artifacts');
  if (start < 0 || (start > 0 && summary[start - 1] !== '\n')) return { markdown: summary, projects: [] };
  const match = /^```pegas-project-artifacts[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t\r\n]*$/.exec(summary.slice(start));
  if (!match || match[1]!.length > 16_384) return { markdown: summary, projects: [] };
  try {
    const projects: unknown = JSON.parse(match[1]!);
    if (!Array.isArray(projects)) return { markdown: summary, projects: [] };
    return { markdown: summary.slice(0, start).trimEnd() || '项目交付完成。', projects: projects.slice(0, MAX_PROJECT_ARTIFACTS) };
  } catch {
    return { markdown: summary, projects: [] };
  }
}

// Pin existing roots to their real paths before the executor can change a symlink.
// For an approved directory yet to be created, pin its nearest existing ancestor.
function pinRoot(path: string): string | null {
  if (!isAbsolute(path)) return null;
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) return null;
    const parent = pinRoot(dirname(path));
    return parent ? join(parent, basename(path)) : null;
  }
}

export function projectArtifactRoots(workDir: string, grantedDirs: string[] = []): string[] {
  return [...new Set([workDir, ...grantedDirs].map((p) => isAbsolute(p) ? pinRoot(resolve(p)) : null)
    .filter((p): p is string => p !== null && dirname(p) !== p))];
}

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function readGit(path: string, ...args: string[]): string | null {
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    return execFileSync('git', ['--no-optional-locks', '-C', path, ...args], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, maxBuffer: 8192,
    }).trim() || null;
  } catch {
    return null;
  }
}

export function makeProjectArtifact(params: {
  taskId: string; runId: string | null; input: unknown; source: ProjectArtifactMetadata['source']; roots?: string[];
}): ArtifactRow {
  const { taskId, runId, source, roots } = params;
  const parsed = ProjectArtifactInputSchema.safeParse(params.input);
  if (!parsed.success || !isAbsolute(parsed.data.path)) {
    throw new HttpError(400, 'invalid_project_path', '请输入本机 Git 仓库的绝对路径。');
  }
  const input: ProjectArtifactInput = parsed.data;
  let path: string;
  try {
    path = realpathSync(input.path);
    if (!statSync(path).isDirectory() || dirname(path) === path) throw new Error('not a project directory');
  } catch {
    throw new HttpError(400, 'invalid_project_path', '项目目录不存在或不可访问。');
  }
  if (roots && !roots.some((root) => within(path, root))) {
    throw new HttpError(403, 'project_path_out_of_scope', '项目目录不在本轮工作目录或已授权目录内。');
  }
  if (readGit(path, 'rev-parse', '--show-toplevel') !== path) {
    throw new HttpError(400, 'not_git_project', '请选择 Git 仓库根目录。');
  }
  const project = ProjectArtifactMetadataSchema.parse({
    source,
    branch: readGit(path, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
    commit: readGit(path, 'rev-parse', '--verify', 'HEAD^{commit}'),
  });
  const id = createHash('sha256').update(JSON.stringify([taskId, runId, path])).digest('hex');
  return {
    id: `art-project-${id}`, taskId, runId, kind: 'project',
    title: input.title ?? basename(path), filePath: path, mimeType: 'inode/directory',
    createdAt: new Date().toISOString(), project,
  };
}
