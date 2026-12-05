import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

const PI_VERSION = '1.7.0';

export function requirePackagedPi(resourcesPath: string, nodeVersion = process.versions.node): string {
  const [major, minor] = nodeVersion.split('.').map(Number);
  if (!(major > 24 || (major === 24 && minor >= 9))) {
    throw new Error(`Pegas 桌面 V3 需要 Node 24.9 或更高版本。当前版本为 ${nodeVersion}。`);
  }

  const cli = join(resourcesPath, 'runtime', 'pi', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  if (!statSync(cli, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('安装包缺少 Pi 运行时。请重新安装 Pegas。');
  }
  const entry = realpathSync(cli);
  const relativeEntry = relative(realpathSync(resourcesPath), entry);
  if (!relativeEntry || relativeEntry === '..' || relativeEntry.startsWith('..' + sep) || isAbsolute(relativeEntry)) {
    throw new Error('Pi 运行时超出安装资源目录。请重新安装 Pegas。');
  }

  let version: string;
  try {
    version = execFileSync(process.execPath, [entry, '--version'], {
      encoding: 'utf8',
      env: { ELECTRON_RUN_AS_NODE: '1' },
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error('无法启动安装包内的 Pi 运行时。请重新安装 Pegas。');
  }
  if (version !== PI_VERSION) {
    throw new Error(`安装包内的 Pi 运行时应为 ${PI_VERSION}。请重新安装 Pegas。`);
  }
  return entry;
}
