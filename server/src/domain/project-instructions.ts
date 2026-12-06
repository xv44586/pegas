import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readFilePrefix } from './read-file-prefix.js';

export const DEFAULT_PROJECT_INSTRUCTIONS_MAX_BYTES = 32 * 1024;
const INSTRUCTION_CANDIDATES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md'] as const;
const PROTECTED_INSTRUCTION_NAMES = new Set(['agents.md', 'agents.override.md', 'claude.md']);

export function isInstructionFile(relativePath: string): boolean {
  const base = relativePath.split('/').at(-1)?.trim().toLowerCase() ?? '';
  return PROTECTED_INSTRUCTION_NAMES.has(base);
}

export interface LoadedProjectInstructions {
  files: string[];
  content: string;
  truncated: boolean;
}

function sliceUtf8Buffer(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

function readSafeRegularFile(absPath: string, rootReal: string, maxReadBytes: number): { text: string; truncated: boolean } | null {
  const st = lstatSync(absPath, { bigint: true, throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) return null;
  const real = realpathSync(absPath);
  if (real !== absPath) return null;
  const rel = relative(rootReal, real);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== st.dev || opened.ino !== st.ino || !opened.isFile() || opened.nlink !== 1n) return null;
    const raw = readFilePrefix(fd, maxReadBytes + 1);
    if (raw.includes(0)) return null;
    const truncated = raw.length > maxReadBytes;
    const text = (truncated ? sliceUtf8Buffer(raw, maxReadBytes) : raw.toString('utf8')).trim();
    return text.length > 0 ? { text, truncated } : null;
  } finally {
    closeSync(fd);
  }
}

function listExactEntries(dir: string): Set<string> | null {
  try {
    return new Set(readdirSync(dir));
  } catch {
    return null;
  }
}

/**
 * Loads project instruction files from rootDir down to currentDir (inclusive):
 * - At most 1 file per directory in priority order: AGENTS.override.md > AGENTS.md > CLAUDE.md
 * - Root-to-leaf order so closer directories override broader guidance
 * - Rejects symlinks/escapes, uses bounded O_NOFOLLOW prefix reads, and never splits UTF-8 codepoints
 */
export function loadProjectInstructions(
  rootDir: string,
  currentDir?: string,
  maxBytes = DEFAULT_PROJECT_INSTRUCTIONS_MAX_BYTES,
): LoadedProjectInstructions {
  const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory()) return { files: [], content: '', truncated: false };
  const rootReal = realpathSync(rootDir);

  const dirs: string[] = [rootReal];
  if (currentDir) {
    const curStat = lstatSync(currentDir, { throwIfNoEntry: false });
    if (curStat?.isDirectory()) {
      const curReal = realpathSync(currentDir);
      const rel = relative(rootReal, curReal);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        let acc = rootReal;
        for (const seg of rel.split(sep).filter(Boolean)) {
          acc = resolve(acc, seg);
          dirs.push(acc);
        }
      }
    }
  }

  const files: string[] = [];
  const sections: string[] = [];
  let usedBytes = 0;
  let truncated = false;

  for (const dir of dirs) {
    const entries = listExactEntries(dir);
    if (!entries) continue;
    for (const candidate of INSTRUCTION_CANDIDATES) {
      if (!entries.has(candidate)) continue;
      const full = join(dir, candidate);
      const budget = Math.max(0, maxBytes - usedBytes);
      const loaded = readSafeRegularFile(full, rootReal, Math.max(budget, 64));
      if (!loaded) continue;
      const relPath = relative(rootReal, full).split(sep).join('/');
      const block = `### ${relPath}\n${loaded.text}`;
      const blockBuf = Buffer.from(block, 'utf8');
      if (loaded.truncated || usedBytes + blockBuf.length > maxBytes) {
        const remaining = Math.max(0, maxBytes - usedBytes);
        if (remaining > 64) {
          const slice = sliceUtf8Buffer(blockBuf, remaining);
          sections.push(`${slice}\n[TRUNCATED]`);
          files.push(full);
        }
        truncated = true;
        break;
      }
      sections.push(block);
      files.push(full);
      usedBytes += blockBuf.length + 2;
      break; // At most 1 instruction file per directory
    }
    if (truncated) break;
  }

  return { files, content: sections.join('\n\n'), truncated };
}
