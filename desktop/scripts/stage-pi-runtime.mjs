import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const version = '1.7.0';
const windows = process.platform === 'win32';
const curl = windows
  ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe')
  : '/usr/bin/curl';
const release = `https://github.com/earendil-works/pi/releases/download/v${version}`;
const piIntegrity = {
  'pi-agent-core': 'pLs/wTAcrUnKDILPHjnd7RiDZSotAhJ965LwVc8x37TeWF+k+vKPMmAW6Z1T8XMQuICbIYusjkT7K0lmjgQwrg==',
  'pi-ai': 'iKryMlUYniwWbU7YU0uS7W0+cGd9c6oJ6PzRLOn8j4+1njG4c+BQq1cNawctx/npDqGeOx8ME7Gkgl6K6arPuw==',
  'pi-codemode': 'fhCoh8TLxhdRTOWSEplwp39Uv+JTsu9pCqtgu9gorO8zcaw92vsbVI/G89yFs92csTo2+yB7EsJq/+725Vj+eA==',
  'pi-coding-agent': 'opRelA1oqV/o+cByICMYU87oiHuICeCkghHMqsZsDwDz9F6qo8HFhoH4J/wZkr6tBeFor7ryOSwEmpZsusYrbA==',
  'pi-mcp': 'ScsDjuFXjT9eKioD5oyZqofDXtaWCMhCBa+1aDSh7WmRACLsohfGQJtAX1rv5OmEbaerrRPgyD5jgwJFBjTFNw==',
  'pi-schema': 'skji4McLg9jum3NFWzFa/4QRGEZhMGnSi3QL8b9VljJkc/QopH2/BFuGKI+VcEwYzKGwsd0I8RzvXGnZGfGltQ==',
  'pi-telemetry': 'QZkngqktohuFZ2TZuJSXDuUntld4sCMW1tkUPaD4moMEX/z1lwcjycXnd9ChO9HNxm/Jfo+UTiC+N2hkAF9b0w==',
  'pi-tui': 'C6vkUYGTeDdl/cMIbFOabSEPMRy9HuaUV76PS2BhvSmWifO5y8Rz8/LgFWqGIIFS7RMqu0gdeEpdXfH8jIp05g==',
};

async function download(url, file, sha256) {
  await run(curl, ['--fail', '--silent', '--show-error', '--location',
    '--proto', '=https', '--proto-redir', '=https', '--retry', '2', '--max-time', '45', '--output', file, url]);
  const contents = await readFile(file);
  if (createHash('sha256').update(contents).digest('hex') !== sha256) {
    throw new Error(`Pi ${version} release file checksum mismatch: ${url}`);
  }
  return contents;
}

export async function stagePiRuntime(destination) {
  const staging = await mkdtemp(join(dirname(destination), '.pi-runtime-'));
  try {
    const lockFile = join(staging, 'package-lock.json');
    const [, lockSource] = await Promise.all([
      download(`${release}/pi-coding-agent-install-package.json`, join(staging, 'package.json'),
        'd7624bfaff7ffc52e677d48b005ce73f6507d1a57bfdcdaf6b4c328166c16202'),
      download(`${release}/pi-coding-agent-install-package-lock.json`, lockFile,
        'b5a15d21f7805cbbb35165202a1177675b675aadf7fca73a4baf24f81527dc82'),
      download(`https://raw.githubusercontent.com/earendil-works/pi/v${version}/LICENSE`, join(staging, 'LICENSE'),
        '4780a6e9d4b2213784027092b8f305d49059728495fab1ddb93f3c6fb8b283c7'),
      // The JavaScript package inherits libraries/LICENSE at its published source revision.
      download('https://raw.githubusercontent.com/standard-webhooks/standard-webhooks/b4d2c14fc5b4ccff3ff271e3b087dff812254c59/libraries/LICENSE',
        join(staging, 'LICENSE.standardwebhooks'), '5ec8c7b26b64d881a6706617bed25c049f97f2f35de034c756de8546fd6dbe27'),
    ]);
    const lock = JSON.parse(lockSource);
    // The published installer lock omits integrity fields for its own Pi packages.
    for (const [name, integrity] of Object.entries(piIntegrity)) {
      const entry = lock.packages[`node_modules/@earendil-works/${name}`];
      const tarball = `https://registry.npmjs.org/@earendil-works/${name}/-/${name}-${version}.tgz`;
      if (entry?.resolved !== tarball || entry.version !== version) {
        throw new Error(`Unexpected Pi dependency: ${name}`);
      }
      entry.integrity = `sha512-${integrity}`;
    }
    await writeFile(lockFile, JSON.stringify(lock, null, 2) + '\n');

    const install = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev', '--workspaces=false'];
    const options = { cwd: staging, timeout: 180_000 };
    if (windows) {
      // The Node installer provides a .cmd wrapper. Run the installed npm CLI without a shell.
      const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
      await run(process.execPath, [npmCli, ...install], options);
    } else {
      await run('npm', install, options);
    }
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
