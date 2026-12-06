import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project, Run, Task } from '@pegas/contracts';
import { describe, expect, it } from 'vitest';
import { WorkspaceToolSession } from '../server/src/bridge/workspace-tools.js';
import { snapshotWorkspaceFile } from '../server/src/bridge/workspace-snapshots.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { createWorkspaceToolScope, prepareRunWorkspace } from '../server/src/executor/run-workspace.js';
import { applyWorkspaceEditTicket, bindWorkspaceEditTicket, parkWorkspaceEdit } from '../server/src/executor/workspace-approval.js';
import { resolveRequestedWorkspaceDir } from '../server/src/api/routes-v3-dispatch.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

function makeTask(id: string, runId: string, overrides: Partial<Task> = {}): Task {
  const now = new Date().toISOString();
  return {
    id, projectId: null, title: '日常办公测试', intent: '整理目录文件', clarifiedGoal: null,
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

describe('AO-05: Non-Git & temporary directory workspace tools with approval + snapshots', () => {
  it('authorizes non-Git directory tasks for read tools, parks writes, and snapshots before approved edit/delete', async () => {
    const area = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-ao05-nongit-')));
    const homeDir = join(area, 'home');
    const candidateRoot = join(homeDir, 'worktrees');
    const officeDir = join(area, 'office-folder');
    mkdirSync(candidateRoot, { recursive: true });
    mkdirSync(officeDir, { recursive: true });
    writeFileSync(join(officeDir, 'notes.md'), 'Q4 原始草稿\n预算 100 万\n', 'utf8');
    writeFileSync(join(officeDir, 'old.txt'), '待删除的旧文件\n', 'utf8');

    const tx = new TransactionManager(join(homeDir, 'test.db'));
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const projects = new ProjectRepository(tx);
    const ops = new OpsRepository(tx);
    const ledger = { tx, tasks, ops, sse: { broadcast: () => {} } };

    try {
      // 1. Standalone task without directory still has NO workspace file access
      const standaloneTask = makeTask('task-standalone', 'run-standalone');
      tasks.insertTask(standaloneTask);
      tasks.insertRun(makeRun('run-standalone', standaloneTask.id));
      const standaloneWs = await prepareRunWorkspace({ homeDir, candidateRoot, tasks, projects, ops, task: standaloneTask, runId: 'run-standalone' });
      expect(standaloneWs?.authorizeToolWorkspace).toBeUndefined();

      // 2. Temporary non-Git directory task gets read access + requiresWriteApproval
      const task = makeTask('task-office', 'run-1', { workspaceMode: { kind: 'directory', targetPath: officeDir } });
      tasks.insertTask(task);
      tasks.insertRun(makeRun('run-1', task.id));
      const ws = await prepareRunWorkspace({ homeDir, candidateRoot, tasks, projects, ops, task, runId: 'run-1' });
      expect(ws?.branchName).toBeNull();
      expect(ws?.requiresWriteApproval).toBe(true);
      expect(ws?.authorizeToolWorkspace?.()).toBe(officeDir);

      const snapshotDir = join(homeDir, 'snapshots', task.id, 'run-2');
      const makeSession = (runId: string, activeWs: NonNullable<typeof ws>, currentTask: Task) => {
        const budget = { taskId: currentTask.id, runId, steps: 0, limit: 50, warningAt: 40, warned: false };
        const scope = createWorkspaceToolScope({
          authorizeToolWorkspace: activeWs.authorizeToolWorkspace!,
          initialPolicy: 'ask', readPolicy: () => 'ask', checkRunning: () => true,
          budget, limits: { maxRunUsd: 1, maxRunToolSteps: 50, maxDailyUsd: 5 }, ops,
          requiresWriteApproval: activeWs.requiresWriteApproval,
          snapshotBeforeWrite: (targetPath) => snapshotWorkspaceFile(snapshotDir, targetPath),
          parkEdit: (op) => parkWorkspaceEdit(ledger, currentTask, runId, op, () => {}, '非 Git 目录写入需经确认。'),
        });
        return { scope, session: new WorkspaceToolSession(scope) };
      };

      const { session } = makeSession('run-1', ws!, task);

      // Read & search work immediately without approval
      expect(session.run({ callId: 'c-list', tool: 'list_dir', args: { path: '.' } })).toMatchObject({ ok: true });
      const readRes = session.run({ callId: 'c-read', tool: 'read_file', args: { path: 'notes.md' } });
      expect(readRes.ok).toBe(true);
      const version = (readRes as { ok: true; data: { version: string } }).data.version;

      // Edit parks for approval and does NOT mutate disk yet
      const editRes = session.run({
        callId: 'c-edit', tool: 'edit_file',
        args: { path: 'notes.md', version, oldText: '预算 100 万', newText: '预算 120 万' },
      });
      expect(editRes).toMatchObject({ ok: false, parked: true });
      expect(readFileSync(join(officeDir, 'notes.md'), 'utf8')).toContain('预算 100 万');

      // Approve edit and resume in run-2 -> snapshot created + file updated
      const editApproval = ops.listPendingApprovals()[0]!;
      expect(editApproval.summary).toContain('修改文件');
      tasks.insertRun(makeRun('run-2', task.id, { parentRunId: 'run-1', triggerKind: 'resume_child', turnId: 'run-1' }));
      tasks.updateTaskStatus(task.id, 'running', 'run-2');
      ops.resolveApproval(editApproval.id, 'approved', null, 'run-2');
      const task2 = tasks.getTask(task.id)!;
      bindWorkspaceEditTicket(ops, task2, ops.getApproval(editApproval.id)!, 'run-2');
      const ws2 = await prepareRunWorkspace({ homeDir, candidateRoot, tasks, projects, ops, task: task2, runId: 'run-2', resumeRun: tasks.getRun('run-1') });
      const { scope: scope2, session: session2 } = makeSession('run-2', ws2!, task2);
      const editMsg = applyWorkspaceEditTicket(ops, tasks, task2, 'run-2', scope2);
      expect(editMsg).toContain('已执行经批准的文件操作');
      expect(readFileSync(join(officeDir, 'notes.md'), 'utf8')).toContain('预算 120 万');

      // Verify pre-write snapshot preserves original text
      const auditEdit = tasks.listAuditByTask(task.id, 10).find((e) => e.entryType === 'workspace_edit_applied');
      const editSnapshot = (JSON.parse(auditEdit?.detailJson ?? '{}') as { snapshotPath?: string }).snapshotPath;
      expect(editSnapshot && existsSync(editSnapshot)).toBe(true);
      expect(readFileSync(editSnapshot!, 'utf8')).toContain('预算 100 万');

      // Create & delete in non-Git dir also park for approval, and delete snapshots before unlinking
      const createRes = session2.run({ callId: 'c-create', tool: 'create_file', args: { path: 'summary.md', content: '# 汇总\n' } });
      expect(createRes).toMatchObject({ ok: false, parked: true });
      expect(existsSync(join(officeDir, 'summary.md'))).toBe(false);
      const createApproval = ops.listPendingApprovals()[0]!;
      expect(createApproval.summary).toContain('新建文件');
      tasks.insertRun(makeRun('run-3', task.id, { parentRunId: 'run-2', triggerKind: 'resume_child', turnId: 'run-1' }));
      tasks.updateTaskStatus(task.id, 'running', 'run-3');
      ops.resolveApproval(createApproval.id, 'approved', null, 'run-3');
      const task3 = tasks.getTask(task.id)!;
      bindWorkspaceEditTicket(ops, task3, ops.getApproval(createApproval.id)!, 'run-3');
      const ws3 = await prepareRunWorkspace({ homeDir, candidateRoot, tasks, projects, ops, task: task3, runId: 'run-3', resumeRun: tasks.getRun('run-2') });
      const { scope: scope3, session: session3 } = makeSession('run-3', ws3!, task3);
      applyWorkspaceEditTicket(ops, tasks, task3, 'run-3', scope3);
      expect(readFileSync(join(officeDir, 'summary.md'), 'utf8')).toBe('# 汇总\n');

      const delRes = session3.run({ callId: 'c-del', tool: 'delete_file', args: { path: 'old.txt' } });
      expect(delRes).toMatchObject({ ok: false, parked: true });
      expect(existsSync(join(officeDir, 'old.txt'))).toBe(true);
      const delApproval = ops.listPendingApprovals()[0]!;
      expect(delApproval.summary).toContain('删除文件');
      tasks.insertRun(makeRun('run-4', task.id, { parentRunId: 'run-3', triggerKind: 'resume_child', turnId: 'run-1' }));
      tasks.updateTaskStatus(task.id, 'running', 'run-4');
      ops.resolveApproval(delApproval.id, 'approved', null, 'run-4');
      const task4 = tasks.getTask(task.id)!;
      bindWorkspaceEditTicket(ops, task4, ops.getApproval(delApproval.id)!, 'run-4');
      const ws4 = await prepareRunWorkspace({ homeDir, candidateRoot, tasks, projects, ops, task: task4, runId: 'run-4', resumeRun: tasks.getRun('run-3') });
      const { scope: scope4 } = makeSession('run-4', ws4!, task4);
      applyWorkspaceEditTicket(ops, tasks, task4, 'run-4', scope4);
      expect(existsSync(join(officeDir, 'old.txt'))).toBe(false);
      const delAudit = tasks.listAuditByTask(task.id, 10).find((e) => e.runId === 'run-4' && e.entryType === 'workspace_edit_applied');
      const delSnapshot = (JSON.parse(delAudit?.detailJson ?? '{}') as { snapshotPath?: string }).snapshotPath;
      expect(delSnapshot && readFileSync(delSnapshot, 'utf8')).toContain('待删除的旧文件');
    } finally {
      tx.close();
      rmSync(area, { recursive: true, force: true });
    }
  });

  it('authorizes non-Git project primary directory and validates requested workspaceDir against L0 boundaries', async () => {
    const area = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-ao05-proj-')));
    const homeDir = join(area, 'home');
    const candidateRoot = join(homeDir, 'worktrees');
    const docsProjectDir = join(area, 'docs-project');
    mkdirSync(candidateRoot, { recursive: true });
    mkdirSync(docsProjectDir, { recursive: true });
    const tx = new TransactionManager(join(homeDir, 'test.db'));
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const projects = new ProjectRepository(tx);
    const ops = new OpsRepository(tx);

    try {
      const now = new Date().toISOString();
      const project: Project = projects.upsert({
        id: 'proj-docs', name: '日常文档', description: '', defaultExecutor: 'pi', mergePolicy: 'manual',
        worktreeBootstrapCmd: null, allowedConnectionIds: [], archivedAt: null, createdAt: now, updatedAt: now,
        workspacePaths: [{ alias: 'main', path: docsProjectDir, isPrimary: true }],
      });
      const task = makeTask('task-docs', 'run-docs', { projectId: project.id });
      tasks.insertTask(task);
      tasks.insertRun(makeRun('run-docs', task.id));
      const ws = await prepareRunWorkspace({ homeDir, candidateRoot, tasks, projects, ops, task, runId: 'run-docs' });
      expect(ws?.branchName).toBeNull();
      expect(ws?.requiresWriteApproval).toBe(true);
      expect(ws?.authorizeToolWorkspace?.()).toBe(docsProjectDir);

      // resolveRequestedWorkspaceDir accepts ordinary dir and rejects missing / L0 homeDir
      expect(resolveRequestedWorkspaceDir(docsProjectDir, homeDir)).toBe(docsProjectDir);
      expect(() => resolveRequestedWorkspaceDir(join(area, 'missing-dir'), homeDir)).toThrow(/不存在/);
      expect(() => resolveRequestedWorkspaceDir(homeDir, homeDir)).toThrow(/受保护/);
    } finally {
      tx.close();
      rmSync(area, { recursive: true, force: true });
    }
  });
});
