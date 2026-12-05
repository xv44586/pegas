import { chmodSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// Publish generated output only after the build finishes. The staging directory
// is a sibling so renames stay on one filesystem and relative source maps work.
export async function replaceBuildDirectory(destination, build) {
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, `.${basename(destination)}-build-`));
  const previous = `${staging}.previous`;
  try {
    await build(staging);
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    const mode = existing?.isDirectory() ? existing.mode & 0o777 : 0o777 & ~process.umask();
    chmodSync(staging, mode);
    let hadPrevious = false;
    try {
      renameSync(destination, previous);
      hadPrevious = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      renameSync(staging, destination);
    } catch (error) {
      if (hadPrevious) {
        try {
          renameSync(previous, destination);
        } catch (restoreError) {
          throw new AggregateError([error, restoreError], `Previous build preserved at ${previous}`);
        }
      }
      throw error;
    }
    if (hadPrevious) rmSync(previous, { recursive: true, force: true });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
