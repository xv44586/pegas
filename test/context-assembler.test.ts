import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project, Task } from '@pegas/contracts';
import { ContextAssembler } from '../server/src/domain/context-assembler.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ContextAssembler & Frozen Snapshot', () => {
  it('assembles 4-segment isolated context, masks secrets in snapshot, and never writes to user repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-v2-ctx-'));
    dirs.push(dir);
    const memoryDir = join(dir, 'memory');
    const projectsDir = join(dir, 'projects');
    const artifactsDir = join(dir, 'artifacts');
    const userRepo = join(dir, 'user-repo');
    const secondaryRepo = join(dir, 'firmware-repo');
    mkdirSync(memoryDir, { recursive: true });
    mkdirSync(join(projectsDir, 'proj-toy'), { recursive: true });
    mkdirSync(userRepo, { recursive: true });
    mkdirSync(secondaryRepo, { recursive: true });

    writeFileSync(join(memoryDir, 'manual.md'), 'Always respond in concise Chinese.');
    writeFileSync(join(projectsDir, 'proj-toy', 'pinned.md'), '- Heartbeat timeout is 15s.');
    writeFileSync(join(userRepo, 'README.md'), '# Smart Toy Server');

    const now = new Date().toISOString();
    const project: Project = {
      id: 'proj-toy',
      name: '智能玩具服务端',
      description: 'Toy backend',
      workspacePaths: [
        { alias: 'server', path: userRepo, isPrimary: true },
        { alias: 'firmware', path: secondaryRepo, isPrimary: false },
      ],
      worktreeBootstrapCmd: null,
      defaultExecutor: 'mock',
      mergePolicy: 'manual',
      allowedConnectionIds: [],
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const task: Task = {
      id: 'task-1',
      projectId: 'proj-toy',
      title: 'Test snapshot masking',
      intent: 'Check token ghp_1234567890abcdefghijkl safely',
      clarifiedGoal: null,
      workspaceMode: { kind: 'none' },
      executorId: 'mock',
      status: 'running',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: 'run-1',
      createdAt: now,
      updatedAt: now,
    };

    const assembler = new ContextAssembler(memoryDir, projectsDir, artifactsDir, new PrivacyMasker());
    const { context, snapshotPath } = assembler.assembleAndFreeze({ task, runId: 'run-1', project });

    expect(context.nativeInstructionHints).toEqual([join(userRepo, 'README.md')]);
    expect(context.secondaryReadOnlyPaths).toEqual([secondaryRepo]);
    expect(context.tokenBreakdown.total).toBeGreaterThan(0);
    expect(existsSync(snapshotPath)).toBe(true);
    expect(readFileSync(snapshotPath, 'utf-8')).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(existsSync(join(userRepo, 'pinned.md'))).toBe(false);
  });
});
