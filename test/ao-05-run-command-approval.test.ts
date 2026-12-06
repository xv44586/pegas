import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Run, Task } from '@pegas/contracts';
import { describe, expect, it } from 'vitest';
import { classifyCommand, decideCommandExecution } from '../server/src/bridge/command-policy.js';
import { runControlledCommand } from '../server/src/bridge/command-runner.js';
import { WorkspaceToolSession } from '../server/src/bridge/workspace-tools.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { applyRunCommandTicket, bindRunCommandTicket, parkRunCommand } from '../server/src/executor/command-approval.js';
import { createWorkspaceToolScope } from '../server/src/executor/run-workspace.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

function makeTask(id: string, runId: string, overrides: Partial<Task> = {}): Task {
  const now = new Date().toISOString();
  return {
    id, projectId: null, title: '命令审批测试', intent: '检查 git 状态并提交', clarifiedGoal: null,
    workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard', executorId: 'pi',
    status: 'running', mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], activeRunId: runId,
    createdAt: now, updatedAt: now, ...overrides,
  };
}

function makeRun(id: string, taskId: string, overrides: Partial<Run> = {}): Run {
  const now = new Date().toISOString();
  return {
    id, taskId, executorId: 'pi', executionMode: 'standard', status: 'running', summary: null,
    worktreePath: null, branchName: null, worktreeCleanedAt: null,
    pgid: null, leaseExpiresAt: null, executorSessionRef: null, contextSnapshotPath: null,
    parentRunId: null, triggerKind: 'initial', triggerInstruction: null, turnId: id,
    startedAt: now, finishedAt: null, errorMessage: null, createdAt: now, ...overrides,
  };
}

describe('AO-05: Controlled run_command policy, runner, and Park-and-Resume approval', () => {
  it('classifies commands accurately and blocks L0 paths and secrets', () => {
    expect(classifyCommand('git status').tier).toBe('read_only');
    expect(classifyCommand('git diff --stat').tier).toBe('read_only');
    expect(classifyCommand('git branch').tier).toBe('read_only');
    expect(classifyCommand('git branch -D feat/old').tier).toBe('workspace_local');
    expect(classifyCommand('pnpm check').tier).toBe('workspace_local');
    expect(classifyCommand('git commit -m "fix"').tier).toBe('workspace_local');
    expect(classifyCommand('git push origin main').tier).toBe('approval_required');
    expect(classifyCommand('git status && rm -rf src').tier).toBe('approval_required');
    expect(classifyCommand("pwd && git status --short && git remote -v && rg --files -g AGENTS.md -g '*telegram*' -g '*user*manual*' -g package.json").tier).toBe('read_only');
    expect(classifyCommand('git log -n 5 | head -n 5').tier).toBe('read_only');
    expect(classifyCommand('git add README.md && git commit -m "fix"').tier).toBe('workspace_local');
    expect(classifyCommand('git status && git push origin main').tier).toBe('approval_required');
    expect(classifyCommand('git status > out.txt').tier).toBe('approval_required');
    expect(classifyCommand('git status && echo $(whoami)').tier).toBe('approval_required');
    expect(classifyCommand('echo "$(whoami)"').tier).toBe('approval_required');
    expect(classifyCommand('git status 2> err.log').tier).toBe('approval_required');
    expect(classifyCommand('git status < input.txt').tier).toBe('approval_required');
    expect(classifyCommand('find . -ok rm {} \\;').tier).toBe('approval_required');
    expect(classifyCommand('ls; rm -rf src').tier).toBe('approval_required');
    expect(classifyCommand('grep foo a.ts || git push origin main').tier).toBe('approval_required');

    // Quote-aware parsing, safe sequential/fallback chains, and stderr-only redirects
    expect(classifyCommand("find docs web -name AGENTS.md -o -iname '*manual*'; find web/src -maxdepth 3 -type f").tier).toBe('read_only');
    expect(classifyCommand("grep -nE '清屏|新对话|新话题|UI-12' docs/ui-ux-v6-design-spec.md docs/ui-ux-v5-unified-thread-architecture.md || true").tier).toBe('read_only');
    expect(classifyCommand("grep -n '<button>' web/src/App.tsx 2>/dev/null").tier).toBe('read_only');
    expect(classifyCommand('pnpm check 2>&1 | tail -n 30').tier).toBe('workspace_local');
    expect(classifyCommand("echo 'a; b || c > d'").tier).toBe('read_only');

    expect(() => classifyCommand('cat ~/.pegas/pegas.db')).toThrow(/受保护/);
    expect(() => classifyCommand('cat .env')).toThrow(/受保护/);
    expect(() => classifyCommand('echo sk-1234567890abcdef1234567890abcdef')).toThrow(/敏感凭据/);

    // Policy matrix
    const localCls = classifyCommand('pnpm test');
    const pushCls = classifyCommand('git push');
    const readCls = classifyCommand('git status');
    expect(decideCommandExecution({ classification: readCls, policy: 'read_only', tainted: true, nonGitWorkspace: true })).toBe('allow');
    expect(decideCommandExecution({ classification: localCls, policy: 'read_only', tainted: false, nonGitWorkspace: false })).toBe('deny');
    expect(decideCommandExecution({ classification: localCls, policy: 'ask', tainted: false, nonGitWorkspace: false })).toBe('approve');
    expect(decideCommandExecution({ classification: localCls, policy: 'workspace_auto', tainted: false, nonGitWorkspace: false })).toBe('allow');
    expect(decideCommandExecution({ classification: localCls, policy: 'workspace_auto', tainted: true, nonGitWorkspace: false })).toBe('approve');
    expect(decideCommandExecution({ classification: localCls, policy: 'workspace_auto', tainted: false, nonGitWorkspace: true })).toBe('approve');
    expect(decideCommandExecution({ classification: pushCls, policy: 'workspace_auto', tainted: false, nonGitWorkspace: false })).toBe('approve');
  });

  it('runs read-only git status directly, parks mutating git commit for approval, and executes it on approved resume', async () => {
    const area = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-ao05-cmd-')));
    const homeDir = join(area, 'home');
    const repo = join(area, 'repo');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-qb', 'main']);
    writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', 'README.md']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init']);
    writeFileSync(join(repo, 'README.md'), 'hello updated\n', 'utf8');

    const tx = new TransactionManager(join(homeDir, 'test.db'));
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const ledger = { tx, tasks, ops, sse: { broadcast: () => {} } };

    try {
      const task = makeTask('task-cmd', 'run-1');
      tasks.insertTask(task);
      tasks.insertRun(makeRun('run-1', task.id, { worktreePath: repo, branchName: 'main' }));

      const budget = { taskId: task.id, runId: 'run-1', steps: 0, limit: 50, warningAt: 40, warned: false };
      const scope = createWorkspaceToolScope({
        authorizeToolWorkspace: () => repo,
        initialPolicy: 'ask', readPolicy: () => 'ask', checkRunning: () => true,
        budget, limits: { maxRunUsd: 1, maxRunToolSteps: 50, maxDailyUsd: 5 }, ops,
        runCommand: async (input) => {
          const decision = decideCommandExecution({
            classification: classifyCommand(input.command), policy: 'ask', tainted: false, nonGitWorkspace: false,
          });
          if (decision === 'approve') {
            parkRunCommand(ledger, task, 'run-1', { ...input, cwd: repo }, () => {});
            return { parked: true, message: '该命令正在等待用户批准。' };
          }
          return runControlledCommand({ cwd: repo, command: input.command, timeoutSeconds: input.timeoutSeconds });
        },
      });
      const session = new WorkspaceToolSession(scope);

      // 1. Read-only git status executes immediately
      const statusRes = await session.runCommand({ callId: 'cmd-1', tool: 'run_command', args: { command: 'git status --short' } });
      expect(statusRes.ok).toBe(true);
      if (statusRes.ok) {
        const data = statusRes.data as { exitCode: number | null; stdout: string };
        expect(data.exitCode).toBe(0);
        expect(data.stdout).toContain('README.md');
      }

      // 2. Mutating git add parks for approval in ask mode
      const addRes = await session.runCommand({
        callId: 'cmd-2', tool: 'run_command', args: { command: 'git add README.md', reason: '暂存 README 修改' },
      });
      expect(addRes).toMatchObject({ ok: false, parked: true });
      const approval = ops.listPendingApprovals()[0]!;
      expect(approval.id.startsWith('run-command:')).toBe(true);
      expect(approval.summary).toContain('git add README.md');

      // 3. Approve and execute via resume ticket in run-2
      tasks.insertRun(makeRun('run-2', task.id, { parentRunId: 'run-1', triggerKind: 'resume_child', turnId: 'run-1', worktreePath: repo, branchName: 'main' }));
      tasks.updateTaskStatus(task.id, 'running', 'run-2');
      ops.resolveApproval(approval.id, 'approved', null, 'run-2');
      const task2 = tasks.getTask(task.id)!;
      bindRunCommandTicket(ops, task2, ops.getApproval(approval.id)!, 'run-2');

      const outcome = await applyRunCommandTicket(ops, tasks, task2, 'run-2', () => ({ root: repo, canEdit: true }));
      expect(outcome).toContain('Pegas 已执行经批准的命令');
      expect(outcome).toContain('退出码：0');
      const staged = execFileSync('git', ['-C', repo, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
      expect(staged.trim()).toBe('README.md');
      const audit = tasks.listAuditByTask(task.id, 10).find((e) => e.entryType === 'run_command_applied');
      expect(audit?.summary).toContain('git add README.md');
    } finally {
      tx.close();
      rmSync(area, { recursive: true, force: true });
    }
  });
});
