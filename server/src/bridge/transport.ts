import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';

export function getBridgeAddress(homeDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return join(homeDir, 'run-bridge.sock');
  const directoryIdentity = realpathSync.native(homeDir).toLowerCase();
  const digest = createHash('sha256').update(directoryIdentity).digest('hex');
  return '\\\\.\\pipe\\pegas-' + digest;
}
