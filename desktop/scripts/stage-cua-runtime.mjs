import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CUA_DRIVER_APP, CUA_DRIVER_SIGNING_REQUIREMENT, CUA_DRIVER_VERSION } from '@pegas/contracts';
import { replaceBuildDirectory } from '../../scripts/build-output.mjs';

const run = promisify(execFile);
const archiveName = `cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-universal`;
const release = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/${archiveName}.tar.gz`;
const archiveSha256 = '4c8428734b51a6a91e04baeafd76357c31855dca2b6a345888b59c84cf7605b4';

export async function stageCuaRuntime(destination) {
  await replaceBuildDirectory(destination, async staging => {
    const archive = join(staging, `${archiveName}.tar.gz`);
    await run('/usr/bin/curl', ['--fail', '--silent', '--show-error', '--location',
      '--proto', '=https', '--proto-redir', '=https', '--retry', '2', '--max-time', '120', '--output', archive, release]);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest('hex') !== archiveSha256) throw new Error(`CuaDriver ${CUA_DRIVER_VERSION} archive checksum mismatch.`);

    const members = [CUA_DRIVER_APP, 'LICENSE', 'THIRD_PARTY_NOTICES.md'].map(name => `${archiveName}/${name}`);
    await run('/usr/bin/tar', ['-xzf', archive, '-C', staging, '--strip-components', '1', ...members]);
    await unlink(archive);

    const app = join(staging, CUA_DRIVER_APP);
    await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', CUA_DRIVER_SIGNING_REQUIREMENT, app]);
    const { stdout } = await run(join(app, 'Contents', 'MacOS', 'cua-driver'), ['--version'], { timeout: 12_000 });
    if (stdout.trim() !== `cua-driver ${CUA_DRIVER_VERSION}`) throw new Error('Unexpected CuaDriver release version.');
  });
}
