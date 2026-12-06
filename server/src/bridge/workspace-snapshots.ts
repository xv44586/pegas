import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { HttpError } from '../domain/errors.js';
import { readFilePrefix } from '../domain/read-file-prefix.js';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

function sanitizeName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').slice(0, 80);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'file';
}

/**
 * Create an immutable pre-write backup of an ordinary local file inside Pegas's managed snapshot root.
 * Throws HttpError if the snapshot cannot be written so the original file remains untouched.
 */
export function snapshotWorkspaceFile(snapshotDir: string, targetPath: string): string {
  try {
    const before = lstatSync(targetPath, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || realpathSync(targetPath) !== targetPath) {
      throw new HttpError(403, 'workspace_path_denied', 'Choose an ordinary path inside this workspace.');
    }
    if (before.size > BigInt(MAX_SNAPSHOT_BYTES)) {
      throw new HttpError(413, 'workspace_snapshot_too_large', '目标文件超过快照上限，已中止写入以保护原文件。');
    }
    const readFd = openSync(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let data: Buffer;
    try {
      const opened = fstatSync(readFd, { bigint: true });
      if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile() || opened.nlink !== 1n) {
        throw new HttpError(409, 'workspace_version_changed', '原文件在备份快照时发生变化，请重试。');
      }
      data = readFilePrefix(readFd, Number(opened.size) + 1);
      if (BigInt(data.length) !== opened.size) {
        throw new HttpError(409, 'workspace_version_changed', '原文件在备份快照时发生变化，请重试。');
      }
    } finally {
      closeSync(readFd);
    }

    mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${stamp}-${randomUUID().slice(0, 8)}-${sanitizeName(basename(targetPath))}`;
    const dest = join(snapshotDir, filename);
    const writeFd = openSync(dest, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      for (let pos = 0; pos < data.length;) {
        const written = writeSync(writeFd, data, pos, data.length - pos, pos);
        if (written === 0) throw new Error('Snapshot write stalled.');
        pos += written;
      }
      fsyncSync(writeFd);
    } finally {
      closeSync(writeFd);
    }
    return dest;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(500, 'workspace_snapshot_failed', '无法创建写前快照，已中止本次修改，原文件未被改动。');
  }
}
