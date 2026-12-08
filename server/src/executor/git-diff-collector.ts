import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { ArtifactRow } from '../storage/repositories/task-repo.js';
import { controlledGitArgs, readControlledGit, readLocalGit } from './controlled-git.js';

const GIT_TIMEOUT_MS = 8_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_UNTRACKED_FILE_BYTES = 32 * 1024;
const MAX_UNTRACKED_FILES = 20;
const MAX_PREVIEW_LINES = 400;
const OWNED_SNAPSHOT_HEADER = '# Pegas: owned workspace snapshot';
const UNAVAILABLE_PATCH = '# [Git Diff 预览暂不可用，请打开本地工作区查看完整改动]';

export interface GitWorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
}

export interface GitRunBaseline {
  repoRoot: string;
  baseHead: string | null;
  worktrees: Map<string, GitWorktreeEntry>;
  ownedScope?: string;
}

export interface DiffFileStat {
  path: string;
  add: number;
  del: number;
}

export interface ParsedDiffArtifact {
  branch?: string;
  worktreePath?: string;
  baseRef?: string;
  headRef?: string;
  commits: string[];
  files: DiffFileStat[];
  lines: string[];
  truncated: boolean;
  ownedSnapshot?: true;
}

type GitReader = (cwd: string, args: string[]) => string | null;

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    });
  } catch {
    return null;
  }
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

export function parseWorktreePorcelain(output: string): Map<string, GitWorktreeEntry> {
  const entries = new Map<string, GitWorktreeEntry>();
  let currentPath: string | null = null;
  let currentHead: string | null = null;
  let currentBranch: string | null = null;

  const flush = () => {
    if (!currentPath) return;
    const normalized = safeRealpath(currentPath);
    entries.set(normalized, { path: normalized, head: currentHead, branch: currentBranch });
    currentPath = null;
    currentHead = null;
    currentBranch = null;
  };

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      currentPath = line.slice('worktree '.length).trim();
    } else if (line.startsWith('HEAD ')) {
      const sha = line.slice('HEAD '.length).trim();
      currentHead = sha && !/^0+$/.test(sha) ? sha : null;
    } else if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      currentBranch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    }
  }
  flush();
  return entries;
}

function readWorktreeEntry(path: string, readGit = runGit): GitWorktreeEntry {
  const head = readGit(path, ['rev-parse', 'HEAD'])?.trim() || null;
  const branch = readGit(path, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || null;
  return { path, head, branch: branch === 'HEAD' ? null : branch };
}

export function readOwnedScope(path: string, readGit: GitReader = readLocalGit): string | null {
  try {
    const gitDirectories = readGit(path, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])?.trimEnd().split('\n');
    if (gitDirectories?.length !== 2) return null;
    return JSON.stringify([path, ...gitDirectories].map((directory) => {
      const real = realpathSync(directory);
      const { dev, ino } = statSync(real, { bigint: true });
      return [real, String(dev), String(ino)];
    }));
  } catch {
    return null;
  }
}

export function captureGitBaseline(workDir: string, ownedWorktreeOnly = false, workspaceBaseHead?: string): GitRunBaseline | null {
  if (!workDir || !existsSync(workDir)) return null;
  const readGit: GitReader = ownedWorktreeOnly ? (cwd, args) => {
    try { return readLocalGit(cwd, args); } catch { return null; }
  } : runGit;
  const top = readGit(workDir, ['rev-parse', '--show-toplevel'])?.trim();
  if (!top) return null;
  const repoRoot = safeRealpath(top);
  const entry = readWorktreeEntry(repoRoot, readGit);
  const baseHead = workspaceBaseHead ?? entry.head;
  if (ownedWorktreeOnly) {
    if (repoRoot !== safeRealpath(workDir) || !baseHead) return null;
    const ownedScope = readOwnedScope(repoRoot, readGit);
    if (!ownedScope) return null;
    return { repoRoot, baseHead, worktrees: new Map([[repoRoot, { ...entry, head: baseHead }]]), ownedScope };
  }
  const wtOut = runGit(repoRoot, ['worktree', 'list', '--porcelain']) ?? '';
  const worktrees = parseWorktreePorcelain(wtOut);
  if (!worktrees.has(repoRoot)) worktrees.set(repoRoot, entry);
  return { repoRoot, baseHead, worktrees };
}

function listUntrackedFiles(cwd: string, readGit: GitReader): string[] {
  const out = readGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  return out?.split('\0').filter(Boolean) ?? [];
}

function buildUntrackedDiffBlocks(cwd: string, files: string[]): string {
  const blocks: string[] = [];
  for (const relPath of files.slice(0, MAX_UNTRACKED_FILES)) {
    const fullPath = join(cwd, relPath);
    if (!existsSync(fullPath)) continue;
    try {
      const real = realpathSync(fullPath);
      if (!real.startsWith(cwd + sep) || !lstatSync(fullPath).isFile()) continue;
      const file = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let buf: Buffer;
      try {
        const stat = fstatSync(file);
        if (!stat.isFile()) continue;
        if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
          blocks.push(
            `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[新增文件过大已省略: ${stat.size} bytes]\n`,
          );
          continue;
        }
        buf = Buffer.alloc(MAX_UNTRACKED_FILE_BYTES + 1);
        const bytesRead = readSync(file, buf);
        if (bytesRead > MAX_UNTRACKED_FILE_BYTES) continue;
        buf = buf.subarray(0, bytesRead);
      } finally {
        closeSync(file);
      }
      if (buf.includes(0)) {
        blocks.push(`diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`);
        continue;
      }
      const text = buf.toString('utf-8');
      const rawLines = text.split('\n');
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
      const body = rawLines.map((l) => `+${l}`).join('\n');
      blocks.push(
        `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${Math.max(1, rawLines.length)} @@\n${body}\n`,
      );
    } catch {
      // Skip unreadable untracked file
    }
  }
  if (files.length > MAX_UNTRACKED_FILES) {
    blocks.push(`# ... 其余 ${files.length - MAX_UNTRACKED_FILES} 个未跟踪文件已省略\n`);
  }
  return blocks.join('\n');
}

function parseDiffStats(diffText: string): DiffFileStat[] {
  const stats: DiffFileStat[] = [];
  let current: DiffFileStat | null = null;
  for (const line of diffText.split('\n')) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header?.[2]) {
      current = { path: header[2], add: 0, del: 0 };
      stats.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) current.add += 1;
    else if (line.startsWith('-')) current.del += 1;
  }
  return stats;
}

function sanitizeFileSlug(input: string): string {
  const cleaned = input.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 48) || 'workspace';
}

function collectSingleWorktreeDiff(params: {
  entry: GitWorktreeEntry;
  baseRef: string | null;
  readGit: GitReader;
  ownedWorktreeOnly?: boolean;
}): { patchText: string; fileCount: number; branch: string | null } | null {
  const { entry, baseRef, readGit, ownedWorktreeOnly } = params;
  if (!existsSync(entry.path)) return null;

  const headRef = readGit(entry.path, ['rev-parse', 'HEAD'])?.trim() || null;
  const branchRaw = readGit(entry.path, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || null;
  const branch = entry.branch ?? (branchRaw && branchRaw !== 'HEAD' ? branchRaw : null);

  let effectiveBase = baseRef;
  if (!ownedWorktreeOnly && effectiveBase && headRef && effectiveBase !== headRef) {
    const mb = readGit(entry.path, ['merge-base', effectiveBase, headRef])?.trim();
    if (mb) effectiveBase = mb;
  }

  const diffBase = effectiveBase ?? headRef ?? '--cached';
  const trackedDiffResult = readGit(entry.path, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', diffBase, '--']);
  const trackedDiff = trackedDiffResult ?? (ownedWorktreeOnly ? UNAVAILABLE_PATCH : '');
  const untracked = listUntrackedFiles(entry.path, readGit);
  const untrackedDiff = untracked.length > 0 ? buildUntrackedDiffBlocks(entry.path, untracked) : '';
  const combinedBody = [trackedDiff.trimEnd(), untrackedDiff.trimEnd()].filter(Boolean).join('\n\n');
  if (!combinedBody && !ownedWorktreeOnly) return null;

  const commits =
    effectiveBase && headRef && effectiveBase !== headRef
      ? (readGit(entry.path, ['log', '--oneline', `${effectiveBase}..${headRef}`]) ?? '')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 20)
      : [];

  const headerLines = [
    ownedWorktreeOnly ? OWNED_SNAPSHOT_HEADER : null,
    branch ? `# Branch: ${branch}` : null,
    `# Worktree: ${entry.path}`,
    effectiveBase && headRef
      ? `# Base: ${effectiveBase.slice(0, 7)} -> ${headRef.slice(0, 7)}${commits.length ? ` (${commits.length} commit${commits.length > 1 ? 's' : ''})` : ''}`
      : headRef
        ? `# Base: ${headRef.slice(0, 7)}`
        : null,
    ...commits.map((c) => `# Commit: ${c}`),
  ].filter((line): line is string => Boolean(line));

  let patchText = `${headerLines.join('\n')}\n\n${combinedBody || '工作区与初始提交一致。'}\n`;
  if (Buffer.byteLength(patchText, 'utf-8') > MAX_DIFF_BYTES) {
    const truncated = Buffer.from(patchText, 'utf-8').subarray(0, MAX_DIFF_BYTES).toString('utf-8');
    patchText = `${truncated}\n\n# [Diff 超过 ${Math.round(MAX_DIFF_BYTES / 1024)} KB 上限已截断]\n`;
  }

  const files = parseDiffStats(combinedBody);
  return { patchText, fileCount: files.length || untracked.length, branch };
}

export function collectRunGitDiffArtifacts(params: {
  baseline: GitRunBaseline | null;
  workDir: string;
  artifactsDir: string;
  taskId: string;
  runId: string;
  ownedWorktreeOnly?: boolean;
}): ArtifactRow[] {
  const { baseline, workDir, artifactsDir, taskId, runId, ownedWorktreeOnly } = params;
  const normalizedWorkDir = safeRealpath(workDir);
  let readGit = runGit;
  if (ownedWorktreeOnly) {
    if (!baseline?.baseHead || !baseline.ownedScope || baseline.repoRoot !== normalizedWorkDir) return [];
    try {
      const args = controlledGitArgs(normalizedWorkDir);
      readGit = (cwd, command) => {
        if (cwd !== normalizedWorkDir) return null;
        try { return readControlledGit([...args, ...command]); } catch { return null; }
      };
      const top = readGit(normalizedWorkDir, ['rev-parse', '--show-toplevel'])?.trim();
      if (!top || safeRealpath(top) !== normalizedWorkDir || readOwnedScope(normalizedWorkDir, readGit) !== baseline.ownedScope) return [];
    } catch {
      return [];
    }
  }
  const repoRoot = baseline?.repoRoot ?? (() => {
    if (!workDir || !existsSync(workDir)) return null;
    const top = runGit(workDir, ['rev-parse', '--show-toplevel'])?.trim();
    return top ? safeRealpath(top) : null;
  })();
  if (!repoRoot) return [];

  const afterWorktrees = ownedWorktreeOnly
    ? new Map([[repoRoot, readWorktreeEntry(repoRoot, readGit)]])
    : parseWorktreePorcelain(runGit(repoRoot, ['worktree', 'list', '--porcelain']) ?? '');
  if (!afterWorktrees.has(repoRoot)) {
    afterWorktrees.set(repoRoot, readWorktreeEntry(repoRoot));
  }

  const candidates: Array<{ entry: GitWorktreeEntry; baseRef: string | null }> = [];
  for (const [wtPath, afterEntry] of afterWorktrees.entries()) {
    const beforeEntry = baseline?.worktrees.get(wtPath);
    if (ownedWorktreeOnly) {
      if (!afterEntry.head || afterEntry.branch !== beforeEntry?.branch) return [];
      candidates.push({ entry: afterEntry, baseRef: baseline!.baseHead });
    } else if (!beforeEntry) {
      // Newly created worktree during this run (e.g. agent ran `git worktree add`)
      candidates.push({ entry: afterEntry, baseRef: baseline?.baseHead ?? null });
    } else if (afterEntry.head !== beforeEntry.head) {
      candidates.push({ entry: afterEntry, baseRef: beforeEntry.head });
    } else if (wtPath === normalizedWorkDir || wtPath === repoRoot) {
      const status = readGit(wtPath, ['status', '--porcelain'])?.trim();
      if (status) candidates.push({ entry: afterEntry, baseRef: beforeEntry.head });
    }
  }

  if (candidates.length === 0) return [];

  const outDir = join(artifactsDir, taskId, runId);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const artifacts: ArtifactRow[] = [];

  candidates.forEach((candidate, idx) => {
    const result = collectSingleWorktreeDiff({ ...candidate, readGit, ownedWorktreeOnly });
    if (!result) return;
    const slug = sanitizeFileSlug(result.branch ?? `change-${idx + 1}`);
    const filePath = join(outDir, `git-diff-${idx + 1}-${slug}.diff`);
    writeFileSync(filePath, result.patchText, { encoding: 'utf-8', mode: 0o600 });
    const titleParts = [result.fileCount > 0 ? '代码变更' : result.patchText.includes(UNAVAILABLE_PATCH) ? 'Diff 预览暂不可用' : '工作区无改动'];
    if (result.branch) titleParts.push(result.branch);
    if (result.fileCount > 0) titleParts.push(`${result.fileCount} 个文件`);
    artifacts.push({
      id: `art-diff-${runId}-${idx + 1}`,
      taskId,
      runId,
      kind: 'diff',
      title: titleParts.join(' · '),
      filePath,
      mimeType: 'text/x-diff',
      createdAt: now,
    });
  });

  return artifacts;
}

export function persistRunGitDiffArtifacts(params: {
  baseline: GitRunBaseline | null;
  workDir: string;
  artifactsDir: string;
  taskId: string;
  runId: string;
  ownedWorktreeOnly?: boolean;
  insertArtifact: (artifact: ArtifactRow) => void;
}): void {
  try {
    const collected = collectRunGitDiffArtifacts(params);
    for (const artifact of collected) params.insertArtifact(artifact);
  } catch (error) {
    console.warn(`[pegas-v2] git diff artifact collection failed (${params.taskId}/${params.runId}):`, error);
  }
}

export function readParsedDiffArtifact(filePath: string, artifactsDir: string): ParsedDiffArtifact | null {
  if (!filePath || !artifactsDir || !existsSync(filePath) || !existsSync(artifactsDir)) return null;
  try {
    const realBase = realpathSync(artifactsDir);
    const realTarget = realpathSync(filePath);
    if (realTarget !== realBase && !realTarget.startsWith(`${realBase}${sep}`)) return null;

    const stat = statSync(realTarget);
    if (!stat.isFile() || stat.size > MAX_DIFF_BYTES + 4096) return null;

    const raw = readFileSync(realTarget, 'utf-8');
    const allLines = raw.split('\n');
    let branch: string | undefined;
    let worktreePath: string | undefined;
    let baseRef: string | undefined;
    let headRef: string | undefined;
    const commits: string[] = [];

    for (const line of allLines) {
      if (line.startsWith('diff --git ')) break;
      if (line.startsWith('# Branch: ')) branch = line.slice('# Branch: '.length).trim();
      else if (line.startsWith('# Worktree: ')) worktreePath = line.slice('# Worktree: '.length).trim();
      else if (line.startsWith('# Base: ')) {
        const baseVal = line.slice('# Base: '.length).trim();
        const arrow = /^([0-9a-f]+)\s*->\s*([0-9a-f]+)/i.exec(baseVal);
        if (arrow) {
          baseRef = arrow[1];
          headRef = arrow[2];
        } else {
          baseRef = baseVal;
        }
      } else if (line.startsWith('# Commit: ')) {
        commits.push(line.slice('# Commit: '.length).trim());
      }
    }

    const files = parseDiffStats(raw);
    const diffStartIdx = allLines.findIndex((l) => l.startsWith('diff --git '));
    const diffBodyLines = diffStartIdx >= 0 ? allLines.slice(diffStartIdx) : allLines;
    const truncated = diffBodyLines.length > MAX_PREVIEW_LINES || raw.includes('上限已截断]')
      || allLines.includes(UNAVAILABLE_PATCH);
    const ownedSnapshot = allLines[0] === OWNED_SNAPSHOT_HEADER;
    const bodyStart = ownedSnapshot && diffStartIdx < 0 ? allLines.indexOf('') + 1 : 0;
    const lines = diffBodyLines.slice(bodyStart, bodyStart + MAX_PREVIEW_LINES);
    if (diffStartIdx >= 0 && allLines.includes(UNAVAILABLE_PATCH)) {
      lines.unshift(UNAVAILABLE_PATCH);
    }

    return {
      branch,
      worktreePath,
      baseRef,
      headRef,
      commits,
      files,
      lines,
      truncated,
      ...(ownedSnapshot ? { ownedSnapshot: true } : {}),
    };
  } catch {
    return null;
  }
}
