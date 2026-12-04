import { readSync } from 'node:fs';

export function readFilePrefix(fd: number, limit: number): Buffer {
  const bytes = Buffer.alloc(limit);
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (count === 0) break;
    offset += count;
  }
  return bytes.subarray(0, offset);
}
