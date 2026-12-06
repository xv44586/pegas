import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';

const BARE_DARWIN_PATHS = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin']);

let cachedDarwinLoginPath: string | null | undefined;

function probeDarwinLoginShellPath(env: NodeJS.ProcessEnv): string | null {
  try {
    const shell = env.SHELL || '/bin/zsh';
    const out = execFileSync(shell, ['-ilc', 'printf %s "$PATH"'], {
      timeout: 3000,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function resetCachedLoginShellPathForTest(): void {
  cachedDarwinLoginPath = undefined;
}

export function resolveToolPath(
  env: NodeJS.ProcessEnv = process.env,
  opts: {
    platform?: NodeJS.Platform;
    execPath?: string;
    home?: string;
    probeLoginShell?: (env: NodeJS.ProcessEnv) => string | null;
  } = {},
): string {
  const platform = opts.platform ?? process.platform;
  const pathDelimiter = platform === 'win32' ? ';' : delimiter;
  const currentEntries = (env.PATH ?? '').split(pathDelimiter).filter(Boolean);

  let leadingEntries = currentEntries;
  if (platform === 'darwin') {
    const hasNonBareEntry = currentEntries.some((entry) => !BARE_DARWIN_PATHS.has(entry));
    if (!hasNonBareEntry) {
      let loginPath: string | null;
      if (opts.probeLoginShell) {
        loginPath = opts.probeLoginShell(env);
      } else {
        if (cachedDarwinLoginPath === undefined) {
          cachedDarwinLoginPath = probeDarwinLoginShellPath(env);
        }
        loginPath = cachedDarwinLoginPath;
      }
      if (loginPath) {
        leadingEntries = [...loginPath.split(pathDelimiter).filter(Boolean), ...currentEntries];
      }
    }
  }

  const execPath = opts.execPath ?? process.execPath;
  const execBase = basename(execPath).toLowerCase();
  const isNodeBinary = execBase === 'node' || execBase === 'node.exe';
  const home = opts.home ?? homedir();
  const fallbacks = platform === 'win32'
    ? (isNodeBinary ? [dirname(execPath)] : [])
    : [
      ...(isNodeBinary ? [dirname(execPath)] : []),
      join(home, '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];

  const merged: string[] = [];
  for (const entry of [...leadingEntries, ...fallbacks]) {
    if (entry && !merged.includes(entry)) merged.push(entry);
  }
  return merged.join(pathDelimiter);
}
