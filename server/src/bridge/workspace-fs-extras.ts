import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync,
  realpathSync, unlinkSync, writeSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import { protectedWorkspacePath } from '../domain/protected-workspace-path.js';
import { readFilePrefix } from '../domain/read-file-prefix.js';

const MAX_CREATE_BYTES = 256 * 1024;
const MAX_SEARCH_FILE_BYTES = 256 * 1024;
const MAX_SEARCH_FILES = 500;
const MAX_SEARCH_MATCHES = 50;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.next', 'release']);
const masker = new PrivacyMasker();

function denied(): HttpError {
  return new HttpError(403, 'workspace_path_denied', 'Choose an ordinary path inside this workspace.');
}

function validateSegments(root: string, relative: string, external: boolean): string[] {
  const segments = relative.split('/');
  if (
    segments.length === 0
    || protectedWorkspacePath(external ? [...root.split(sep), ...segments] : segments)
    || segments.some((s) => !s || s === '.' || s === '..' || /[\x00-\x1f\x7f:\\]/.test(s) || /[. ]$/.test(s))
  ) {
    throw denied();
  }
  return segments;
}

function isManualFile(segments: string[]): boolean {
  return segments.at(-1)?.toLowerCase() === 'manual.md';
}

export interface PlannedCreateFile {
  target: string;
  directoryIdentity: string;
  segments: string[];
}

export function checkCreateWorkspaceFile(root: string, relative: string, content: string, external: boolean): PlannedCreateFile {
  const segments = validateSegments(root, relative, external);
  if (isManualFile(segments)) throw denied();
  if (content.includes('\0')) {
    throw new HttpError(415, 'workspace_file_type', 'The workspace tool accepts UTF-8 text only.');
  }
  if (masker.mask(content) !== content) throw denied();
  const buf = Buffer.from(content, 'utf8');
  if (buf.byteLength > MAX_CREATE_BYTES) {
    throw new HttpError(413, 'workspace_file_too_large', 'New file content exceeds the 256 KiB workspace limit.');
  }
  let current = root;
  let lastExisting = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i]!);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(current) !== current) throw denied();
      lastExisting = current;
    } else {
      break;
    }
  }
  const target = join(root, ...segments);
  if (lstatSync(target, { throwIfNoEntry: false })) {
    throw new HttpError(409, 'workspace_file_exists', 'File already exists; use edit_file to modify it.');
  }
  const dirStat = lstatSync(lastExisting, { bigint: true });
  return { target, directoryIdentity: `${dirStat.dev}:${dirStat.ino}`, segments };
}

export interface PlannedDeleteFile {
  target: string;
  fileIdentity: string;
  directoryIdentity: string;
  previewText: string;
}

export function checkDeleteWorkspaceFile(root: string, relative: string, external: boolean): PlannedDeleteFile {
  const segments = validateSegments(root, relative, external);
  if (isManualFile(segments)) throw denied();
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new HttpError(404, 'workspace_file_missing', 'The workspace path does not exist.');
    if (stat.isSymbolicLink() || realpathSync(current) !== current) throw denied();
    if (i < segments.length - 1) {
      if (!stat.isDirectory()) throw denied();
    } else if (!stat.isFile() || stat.nlink !== 1) {
      throw denied();
    }
  }
  const fileStat = lstatSync(current, { bigint: true });
  const parentDir = join(root, ...segments.slice(0, -1));
  const dirStat = lstatSync(parentDir, { bigint: true });
  const fd = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let previewText = '';
  try {
    const sample = readFilePrefix(fd, 2000);
    previewText = sample.includes(0) ? '[binary file]' : masker.mask(sample.toString('utf8'));
  } finally {
    closeSync(fd);
  }
  return {
    target: current,
    fileIdentity: `${fileStat.dev}:${fileStat.ino}`,
    directoryIdentity: `${dirStat.dev}:${dirStat.ino}`,
    previewText,
  };
}

export function createWorkspaceFile(root: string, relative: string, content: string, external: boolean) {
  const segments = validateSegments(root, relative, external);
  if (isManualFile(segments)) throw denied();
  if (content.includes('\0')) {
    throw new HttpError(415, 'workspace_file_type', 'The workspace tool accepts UTF-8 text only.');
  }
  if (masker.mask(content) !== content) throw denied();
  const buf = Buffer.from(content, 'utf8');
  if (buf.byteLength > MAX_CREATE_BYTES) {
    throw new HttpError(413, 'workspace_file_too_large', 'New file content exceeds the 256 KiB workspace limit.');
  }
  let current = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i]!);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      mkdirSync(current, { mode: 0o700 });
    } else if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(current) !== current) {
      throw denied();
    }
  }
  const target = join(current, segments[segments.length - 1]!);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing) {
    throw new HttpError(409, 'workspace_file_exists', 'File already exists; use edit_file to modify it.');
  }
  const fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, buf);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return {
    path: relative,
    bytes: buf.byteLength,
    version: createHash('sha256').update(buf).digest('hex'),
  };
}

export function deleteWorkspaceFile(root: string, relative: string, external: boolean) {
  const segments = validateSegments(root, relative, external);
  if (isManualFile(segments)) throw denied();
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new HttpError(404, 'workspace_file_missing', 'The workspace path does not exist.');
    if (stat.isSymbolicLink() || realpathSync(current) !== current) throw denied();
    if (i < segments.length - 1) {
      if (!stat.isDirectory()) throw denied();
    } else if (!stat.isFile() || stat.nlink !== 1) {
      throw denied();
    }
  }
  unlinkSync(current);
  return { path: relative, deleted: true };
}

export function searchWorkspaceText(
  root: string,
  query: string,
  subpath: string | undefined,
  external: boolean,
): { query: string; matches: Array<{ path: string; line: number; preview: string }>; truncated: boolean } {
  const needle = query.trim().toLowerCase();
  if (!needle) throw new HttpError(400, 'workspace_tool_input', 'Search query must be non-empty.');
  let startDir = root;
  const baseSegments: string[] = [];
  if (subpath && subpath !== '.') {
    const segs = validateSegments(root, subpath, external);
    for (const seg of segs) {
      startDir = join(startDir, seg);
      const stat = lstatSync(startDir, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(startDir) !== startDir) throw denied();
      baseSegments.push(seg);
    }
  }
  const matches: Array<{ path: string; line: number; preview: string }> = [];
  let scanned = 0;
  let truncated = false;
  const stack: Array<{ abs: string; relParts: string[] }> = [{ abs: startDir, relParts: baseSegments }];
  while (stack.length > 0 && !truncated) {
    const { abs, relParts } = stack.pop()!;
    const dir = opendirSync(abs);
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        const nextParts = [...relParts, entry.name];
        if (protectedWorkspacePath(external ? [...root.split(sep), ...nextParts] : nextParts)) continue;
        const full = join(abs, entry.name);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) stack.push({ abs: full, relParts: nextParts });
          continue;
        }
        if (!st.isFile() || st.nlink !== 1 || st.size > MAX_SEARCH_FILE_BYTES) continue;
        scanned += 1;
        if (scanned > MAX_SEARCH_FILES) {
          truncated = true;
          break;
        }
        const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let raw: Buffer;
        try {
          const opened = fstatSync(fd);
          if (!opened.isFile() || opened.size > MAX_SEARCH_FILE_BYTES) continue;
          raw = readFilePrefix(fd, MAX_SEARCH_FILE_BYTES + 1);
          if (raw.length > MAX_SEARCH_FILE_BYTES) continue;
        } finally {
          closeSync(fd);
        }
        if (raw.includes(0)) continue; // skip binary files
        const lines = raw.toString('utf8').split('\n');
        const relPath = nextParts.join('/');
        for (let idx = 0; idx < lines.length; idx += 1) {
          const line = lines[idx]!;
          if (line.toLowerCase().includes(needle)) {
            matches.push({ path: relPath, line: idx + 1, preview: masker.mask(line.trim()).slice(0, 200) });
            if (matches.length >= MAX_SEARCH_MATCHES) {
              truncated = true;
              break;
            }
          }
        }
        if (truncated) break;
      }
    } finally {
      dir.closeSync();
    }
  }
  return { query, matches, truncated };
}
