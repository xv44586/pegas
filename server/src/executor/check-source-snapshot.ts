import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { protectedWorkspacePath } from '../domain/protected-workspace-path.js';
import { controlledGitEnv } from './controlled-git.js';

const git = promisify(execFile);
const MAX_FILES = 5_000;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;

async function verifyPath(root: string, segments: string[]): Promise<string | null> {
  let path = root;
  for (let index = 0; index < segments.length; index += 1) {
    path = join(path, segments[index]!);
    try {
      const entry = await lstat(path);
      if (index < segments.length - 1 ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  if (await realpath(path) !== path) throw new Error('项目文件路径在准备检查时发生变化。');
  return path;
}

async function readOwnedFile(path: string, remaining: number) {
  const before = await lstat(path, { bigint: true });
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.ino !== before.ino || stat.dev !== before.dev || await realpath(path) !== path) {
      throw new Error('项目文件在准备检查时发生变化。');
    }
    if (stat.size > BigInt(Math.min(remaining, MAX_FILE_BYTES))) throw new Error('工作区文件超过隔离检查的复制限制。');
    const data = Buffer.alloc(Number(stat.size) + 1);
    let length = 0;
    while (length < data.length) {
      const { bytesRead } = await handle.read(data, length, data.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (stat.size !== BigInt(length) || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) {
      throw new Error('项目文件在准备检查时发生变化。');
    }
    return { data: data.subarray(0, length), mode: Number(stat.mode & 0o755n) | 0o600 };
  } finally {
    await handle.close();
  }
}

export async function snapshotProjectSource(root: string, destination?: string, signal?: AbortSignal): Promise<string> {
  const rootStat = await lstat(root, { bigint: true });
  if (!rootStat.isDirectory() || await realpath(root) !== root) throw new Error('项目工作区在准备检查时发生变化。');
  const { stdout } = await git('git', ['-C', root, '-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'buffer', env: controlledGitEnv(), timeout: 8_000, maxBuffer: 4 * 1024 * 1024, signal,
  });
  const files = [...new Set(stdout.toString('utf8').split('\0').filter(Boolean))].sort();
  if (files.length > MAX_FILES) throw new Error('工作区文件数超过隔离检查的复制限制。');
  const digest = createHash('sha256');
  let remaining = MAX_BYTES;
  for (const relative of files) {
    signal?.throwIfAborted();
    const segments = relative.split('/');
    if (segments.some((s) => !s || s === '.' || s === '..' || /[\\\x00-\x1f\x7f]/.test(s)) || protectedWorkspacePath(segments)) continue;
    const path = await verifyPath(root, segments);
    if (!path) continue;
    const { data, mode } = await readOwnedFile(path, remaining);
    remaining -= data.length;
    digest.update(JSON.stringify([relative, mode, data.length])).update('\0').update(data);
    if (destination) {
      const file = join(destination, ...segments);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, data, { flag: 'wx', mode, signal });
    }
  }
  const currentRoot = await lstat(root, { bigint: true });
  if (rootStat.dev !== currentRoot.dev || rootStat.ino !== currentRoot.ino) throw new Error('项目工作区在准备检查时发生变化。');
  return digest.digest('hex');
}
