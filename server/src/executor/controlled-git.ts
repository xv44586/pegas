import { execFileSync } from 'node:child_process';

export function controlledGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('GIT_')) delete env[key];
  }
  return { ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
}

const options = {
  encoding: 'utf-8',
  stdio: ['ignore', 'pipe', 'pipe'],
  timeout: 8_000,
  maxBuffer: 8 * 1024 * 1024,
} as const;

export function readLocalGit(cwd: string, args: string[]): string {
  return readControlledGit(['-C', cwd, ...args]);
}

export function controlledGitArgs(cwd: string, hooksPath?: string): string[] {
  const args = ['-C', cwd, '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-c', 'submodule.recurse=false'];
  if (hooksPath) args.push('-c', `core.hooksPath=${hooksPath}`);

  // Worktree checkout and diff can invoke configured smudge, process, and clean drivers.
  // Override each driver in the subprocess without writing to the source repository config.
  const keys = readLocalGit(cwd, ['config', '--null', '--name-only', '--list']).split('\0');
  const drivers = new Set(keys.flatMap((key) => {
    const match = /^(filter\..+)\.(clean|smudge|process|required)$/.exec(key);
    return match?.[1] ? [match[1]] : [];
  }));
  for (const driver of drivers) {
    args.push('-c', `${driver}.clean=`, '-c', `${driver}.smudge=`, '-c', `${driver}.process=`, '-c', `${driver}.required=false`);
  }
  return args;
}

export function readControlledGit(args: string[]): string {
  return execFileSync('git', args, { ...options, stdio: [...options.stdio], env: controlledGitEnv() });
}

export function isUnchangedProjectTree(authorize: () => string, baseHead: string): boolean {
  try {
    const root = authorize();
    return readLocalGit(root, ['rev-parse', 'HEAD']).trim() === baseHead
      && readControlledGit([...controlledGitArgs(root), '--no-optional-locks', 'status',
        '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']) === ''
      && authorize() === root;
  } catch {
    return false;
  }
}
