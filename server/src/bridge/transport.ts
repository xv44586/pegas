import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const socketName = 'run-bridge.sock';
// Leave room for the NUL terminator in Darwin's 104-byte sun_path.
const unixAddressLimit = 103;

export function getBridgeAddress(homeDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const directoryIdentity = realpathSync.native(homeDir).toLowerCase();
    const digest = createHash('sha256').update(directoryIdentity).digest('hex');
    return '\\\\.\\pipe\\pegas-' + digest;
  }

  const address = resolve(homeDir, socketName);
  if (Buffer.byteLength(address) <= unixAddressLimit) return address;
  const directory = realpathSync.native(resolve(homeDir));
  const canonicalAddress = join(directory, socketName);
  if (Buffer.byteLength(canonicalAddress) <= unixAddressLimit) return canonicalAddress;

  // Shorten the address while leaving the socket and its single-instance lock in PEGAS_HOME.
  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error('Local Bridge directory requires a Unix user.');
  const privateDirectory = join('/tmp', `pegas-bridge.${uid}`);
  mkdirSync(privateDirectory, { recursive: true, mode: 0o700 });
  const owner = lstatSync(privateDirectory);
  if (!owner.isDirectory() || owner.uid !== uid || (owner.mode & 0o7777) !== 0o700) {
    throw new Error(`Local Bridge directory must be private and owned by the current user: ${privateDirectory}`);
  }

  const digest = createHash('sha256').update(directory).digest('base64url');
  const alias = join(privateDirectory, digest);
  try {
    symlinkSync(directory, alias, 'dir');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!lstatSync(alias).isSymbolicLink() || readlinkSync(alias) !== directory) {
    throw new Error(`Local Bridge directory alias has an unexpected target: ${alias}`);
  }
  return join(alias, socketName);
}
