import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

const PI_VERSION = '1.7.0';
const piEnvironmentKeys = new Set(['PEGAS_V3_PI_RPC', 'PEGAS_V3_PI_ENTRY', 'PEGAS_V3_PI_BIN', 'NODE_OPTIONS', 'NODE_PATH']);

interface LocalPiEnvironmentOptions {
  packaged: boolean;
  resourcesPath?: string;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  executable?: string;
}

export function configureLocalPiEnvironment(env: NodeJS.ProcessEnv, {
  packaged, resourcesPath, platform = process.platform, nodeVersion = process.versions.node, executable = process.execPath,
}: LocalPiEnvironmentOptions): void {
  if (platform === 'win32') {
    // Windows treats environment variable names case-insensitively. The copied object does not.
    for (const key of Object.keys(env)) {
      const canonical = key.toUpperCase();
      if (key === canonical || !piEnvironmentKeys.has(canonical)) continue;
      env[canonical] ??= env[key];
      delete env[key];
    }
  }
  delete env.PEGAS_V3_PI_RPC;
  delete env.PEGAS_V3_PI_ENTRY;
  if (!packaged || (platform !== 'darwin' && platform !== 'win32')) return;
  if (!resourcesPath) throw new Error('找不到应用安装资源。请重新安装 Pegas。');
  env.PEGAS_V3_PI_ENTRY = requirePackagedPi(resourcesPath, nodeVersion, executable);
  delete env.PEGAS_V3_PI_BIN;
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
}

export function requirePackagedPi(resourcesPath: string, nodeVersion = process.versions.node, executable = process.execPath): string {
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
    version = execFileSync(executable, [entry, '--version'], {
      encoding: 'utf8',
      env: { ELECTRON_RUN_AS_NODE: '1' },
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error('无法启动安装包内的 Pi 运行时。请重新安装 Pegas。');
  }
  const parsed = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  const compatible = parsed !== null && Number(parsed[1]) === 1 && Number(parsed[2]) >= 7;
  if (!compatible) {
    throw new Error(`安装包内的 Pi 运行时应为 ${PI_VERSION} 或兼容的 1.x 版本。请重新安装 Pegas。`);
  }
  return entry;
}
