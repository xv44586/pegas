import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runControlledCommand } from '../server/src/bridge/command-runner.js';
import { resetCachedLoginShellPathForTest, resolveToolPath } from '../server/src/bridge/shell-path.js';
import { prepareOfflinePnpmDeps, WorktreeManager } from '../server/src/executor/worktree-manager.js';

afterEach(() => {
  resetCachedLoginShellPathForTest();
});

describe('AO-05: Worker shell PATH preservation and controlled worktree offline pnpm deps', () => {
  it('preserves user-selected nvm PATH ahead of /opt/homebrew/bin without probing login shell', () => {
    const probe = vi.fn(() => '/should/not/be/called');
    const resolved = resolveToolPath(
      { PATH: '/Users/dev/.nvm/versions/node/v24.22.1/bin:/opt/homebrew/bin:/usr/bin:/bin' },
      { platform: 'darwin', execPath: '/opt/homebrew/bin/node', home: '/Users/dev', probeLoginShell: probe },
    );
    const entries = resolved.split(':');
    expect(probe).not.toHaveBeenCalled();
    expect(entries.indexOf('/Users/dev/.nvm/versions/node/v24.22.1/bin')).toBe(0);
    expect(entries.indexOf('/Users/dev/.nvm/versions/node/v24.22.1/bin')).toBeLessThan(entries.indexOf('/opt/homebrew/bin'));
  });

  it('probes darwin login shell PATH when process PATH only contains bare system directories', () => {
    const probe = vi.fn(() => '/Users/dev/.nvm/versions/node/v24.22.1/bin:/opt/homebrew/bin:/usr/bin:/bin');
    const resolved = resolveToolPath(
      { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      { platform: 'darwin', execPath: '/Applications/Pegas.app/Contents/MacOS/Pegas', home: '/Users/dev', probeLoginShell: probe },
    );
    const entries = resolved.split(':');
    expect(probe).toHaveBeenCalledTimes(1);
    expect(entries[0]).toBe('/Users/dev/.nvm/versions/node/v24.22.1/bin');
    expect(entries).not.toContain('/Applications/Pegas.app/Contents/MacOS');
  });

  it('preserves PATH precedence inside runControlledCommand without macOS path_helper reordering', async () => {
    if (process.platform === 'win32') return;
    const area = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-ao05-path-')));
    const fakeBin = join(area, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    const fakeTool = join(fakeBin, 'pegas-path-probe');
    writeFileSync(fakeTool, '#!/bin/sh\necho fake-node-24\n', 'utf8');
    chmodSync(fakeTool, 0o755);

    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${prevPath ?? '/usr/bin:/bin'}`;
    try {
      const res = await runControlledCommand({
        cwd: area,
        command: 'echo "$PATH" && pegas-path-probe',
        timeoutSeconds: 10,
      });
      expect(res.exitCode).toBe(0);
      const lines = res.stdout.trim().split('\n');
      expect(lines[0]?.split(':')[0]).toBe(fakeBin);
      expect(lines[1]).toBe('fake-node-24');
    } finally {
      process.env.PATH = prevPath;
      rmSync(area, { recursive: true, force: true });
    }
  });

  it('runs frozen offline no-script pnpm install only when pnpm-lock.yaml exists and node_modules is absent', async () => {
    const area = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-ao05-pnpm-')));
    const runner = vi.fn(async () => ({ stdout: '', stderr: '' }));
    try {
      // Missing package.json & lockfile -> skipped
      expect(await prepareOfflinePnpmDeps(area, runner)).toBe(false);
      expect(runner).not.toHaveBeenCalled();

      // With package.json & pnpm-lock.yaml -> runs offline frozen no-scripts install
      writeFileSync(join(area, 'package.json'), '{"name":"fixture"}\n', 'utf8');
      writeFileSync(join(area, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n', 'utf8');
      expect(await prepareOfflinePnpmDeps(area, runner)).toBe(true);
      expect(runner).toHaveBeenCalledTimes(1);
      expect(runner).toHaveBeenCalledWith(
        process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
        ['install', '--frozen-lockfile', '--offline', '--ignore-scripts'],
        expect.objectContaining({ cwd: area, timeout: 15_000 }),
      );

      // Once node_modules exists -> skipped
      mkdirSync(join(area, 'node_modules'));
      expect(await prepareOfflinePnpmDeps(area, runner)).toBe(false);
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(area, { recursive: true, force: true });
    }
  });

  it('invokes offline dependency preparation on controlledCheckout and stays resilient when it fails', async () => {
    const area = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-ao05-wt-')));
    const repo = join(area, 'repo');
    const worktreesDir = join(area, 'worktrees');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-qb', 'main']);
    writeFileSync(join(repo, 'package.json'), '{"name":"fixture"}\n', 'utf8');
    writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init']);

    const prepareSpy = vi.fn(async () => {
      throw new Error('offline store miss');
    });
    const manager = new WorktreeManager(worktreesDir, prepareSpy);
    try {
      const created = await manager.create({
        repoPath: repo,
        taskId: 'task-1',
        runId: 'run-1',
        baseBranch: 'main',
        controlledCheckout: true,
      });
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      expect(prepareSpy).toHaveBeenCalledWith(created.worktreePath);
    } finally {
      rmSync(area, { recursive: true, force: true });
    }
  });
});
