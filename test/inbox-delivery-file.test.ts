import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { loadConfig } from '../server/src/config.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

it.each([false, true])('scopes delivery file reads with V3 enabled=%s', async (v3) => {
  const root = mkdtempSync(join(tmpdir(), 'pegas-inbox-file-'));
  const config = loadConfig({
    PEGAS_HOME: join(root, 'data'), PEGAS_API_TOKEN: 'inbox-file-test',
    ...(v3 ? { PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: '/usr/bin/true' } : {}),
  });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const { server } = createApiServer({
    config, tx, tasks, projects: new ProjectRepository(tx), executors: new ExecutorRegistry(), sse: new SseHub(),
  });
  const taskId = 'historical-task';
  const runId = 'historical-run';
  const eventId = `delivery:${runId}`;
  const report = '装修博主_头部拆解.md';
  const linkedReport = '完整%20报告.md';
  const body = '# 报告\n\n| 原型 | 收入 |\n| --- | --- |\n| 内容 | 交付 |\n';
  const now = new Date().toISOString();
  try {
    writeFileSync(join(config.homeDir, report), body);
    writeFileSync(join(config.homeDir, linkedReport), 'linked historical report');
    writeFileSync(join(config.homeDir, '未引用.md'), 'unreferenced');
    writeFileSync(join(config.homeDir, '.hidden.md'), 'hidden');
    writeFileSync(join(root, 'outside.md'), 'outside the workspace');
    symlinkSync(join(root, 'outside.md'), join(config.homeDir, 'alias.md'));
    mkdirSync(config.memoryDir, { recursive: true });
    writeFileSync(join(config.memoryDir, 'private.md'), 'private');
    mkdirSync(join(config.homeDir, 'directory.md'));
    writeFileSync(join(config.homeDir, 'big.md'), Buffer.alloc(1024 * 1024 + 1, 'a'));
    tasks.insertTask({
      id: taskId, projectId: null, title: '历史交付', intent: '写报告', clarifiedGoal: null, status: 'completed',
      executorId: 'dsh', workerProfile: 'general', executionMode: 'standard', workspaceMode: { kind: 'none' },
      upstreamTaskIds: [], activeRunId: runId, reopenedCount: 0, mergedAt: null, createdAt: now, updatedAt: now,
    });
    tasks.insertRun({
      id: runId, taskId, status: 'succeeded', executorId: 'dsh', executionMode: 'standard', worktreePath: config.homeDir,
      parentRunId: null, triggerKind: 'initial', triggerInstruction: null, pgid: null, leaseExpiresAt: null,
      branchName: null, worktreeCleanedAt: null, executorSessionRef: null, contextSnapshotPath: null,
      summary: null, errorMessage: null, startedAt: now, finishedAt: now, createdAt: now,
    });
    const refs = [report, 'alias.md', '../outside.md', '.hidden.md', 'memory/private.md', 'directory.md', 'big.md', 'missing.md'];
    tasks.insertTimelineEvent({
      id: eventId, taskId, runId, kind: 'delivery_card', sourceChannel: 'web',
      content: [
        refs.map((path) => '`' + path + '`').join('、'),
        '',
        '[完整报告][report]',
        '',
        '[report]: ./完整%2520报告.md',
        '[unreferenced]: ./未引用.md',
      ].join('\n'), externalMessageId: null,
      steerConsumedByRunId: null, metadata: {}, createdAt: now,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const get = (path: string, authorized = true, event = eventId) => fetch(
      `http://127.0.0.1:${port}/v1/deliveries/${encodeURIComponent(event)}/file?${new URLSearchParams({ path })}`,
      { headers: authorized ? { authorization: `Bearer ${config.apiToken}` } : {} },
    );

    expect((await get(report, false)).status).toBe(401);
    const response = await get(report);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await response.text()).toBe(body);
    const linked = await get(`./${linkedReport}`);
    expect(linked.status).toBe(200);
    expect(await linked.text()).toBe('linked historical report');
    for (const path of ['未引用.md', ...refs.slice(1), '/etc/passwd', 'https://example.com/file.md']) {
      expect((await get(path)).status, path).toBe(404);
    }
    expect((await get(report, true, 'unrelated-event')).status).toBe(404);

    const worktree = join(config.worktreesDir, 'task-worktree');
    mkdirSync(worktree);
    writeFileSync(join(worktree, report), 'worktree report');
    tx.db.prepare('UPDATE runs SET worktree_path = ? WHERE id = ?').run(worktree, runId);
    const scoped = await get(report);
    expect(scoped.status).toBe(200);
    expect(await scoped.text()).toBe('worktree report');
    const priorRun = tasks.getRun(runId)!;
    const nextRunId = 'newer-run';
    tasks.insertRun({ ...priorRun, id: nextRunId, status: 'running', parentRunId: runId, triggerKind: 'rework_child' });
    tasks.updateTaskStatus(taskId, 'running', nextRunId);
    writeFileSync(join(worktree, report), 'newer in-place report');
    const afterNewRun = await get(report);
    expect(afterNewRun.status).toBe(v3 ? 404 : 200);
    if (!v3) expect(await afterNewRun.text()).toBe('newer in-place report');
    tasks.updateTaskStatus(taskId, 'completed', runId);
    tx.db.prepare('UPDATE runs SET worktree_path = ? WHERE id = ?').run(config.memoryDir, runId);
    writeFileSync(join(config.memoryDir, report), 'private working directory');
    expect((await get(report)).status).toBe(404);
    expect(tasks.getTask(taskId)?.activeRunId).toBe(runId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(root, { recursive: true, force: true });
  }
});
