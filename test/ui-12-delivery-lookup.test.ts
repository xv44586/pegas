import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Run, Task, TimelineEvent } from '@pegas/contracts';
import { expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

it('looks up an authenticated delivery outside the first page and rejects unrelated history', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pegas-delivery-lookup-'));
  const token = randomUUID();
  const config = loadConfig({ PEGAS_HOME: root, PEGAS_API_TOKEN: token, PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const projects = new ProjectRepository(tx);
  const executors = new ExecutorRegistry();
  const sse = new SseHub();
  const runManager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config, executors },
    control: { sse },
  });
  const { server } = createApiServer({ config, tx, tasks, ops, projects, executors, sse, runManager });
  const first = '2026-12-04T00:00:00.000Z';
  const task: Task = {
    id: 'fixture-task', projectId: null, title: '配送', intent: '检查配送费用', clarifiedGoal: null,
    workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard', executorId: 'pi',
    status: 'waiting_approval', mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
    activeRunId: null, createdAt: first, updatedAt: first,
  };
  const run: Run = {
    id: 'fixture-run', taskId: task.id, executorId: 'pi', executionMode: 'standard', status: 'succeeded',
    pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
    executorSessionRef: null, contextSnapshotPath: null, summary: '第一份原报告',
    errorMessage: null, startedAt: first, finishedAt: first, createdAt: first,
  };
  const delivery: TimelineEvent = {
    id: 'delivery:fixture-run', taskId: task.id, runId: run.id, kind: 'delivery_card', content: '第一份原报告',
    createdAt: first, sourceChannel: 'web', externalMessageId: null, steerConsumedByRunId: null,
    metadata: { title: task.title },
  };

  try {
    mkdirSync(config.artifactsDir, { recursive: true });
    const diffPath = join(config.artifactsDir, 'fixture.diff');
    writeFileSync(diffPath, 'diff --git a/check.txt b/check.txt\n--- a/check.txt\n+++ b/check.txt\n@@ -1 +1 @@\n-old\n+archived snapshot\n');
    tx.run(() => {
      tasks.insertTask(task);
      tasks.insertTask({ ...task, id: 'other-task' });
      tasks.insertRun(run);
      tasks.insertRun({ ...run, id: 'partial-run', status: 'waiting_approval' });
      tasks.insertRun({ ...run, id: 'other-run', taskId: 'other-task' });
      const artifact = { id: 'recorded-diff', taskId: task.id, runId: run.id, kind: 'diff', title: '冻结补丁',
        filePath: diffPath, createdAt: first, mimeType: 'text/x-diff' } as const;
      tasks.insertArtifact(artifact);
      tasks.insertArtifact({ ...artifact, id: 'other-diff', taskId: 'other-task', runId: 'other-run' });
      tasks.insertArtifact({ ...artifact, id: 'unrelated-run-diff', runId: 'other-run' });
      tasks.insertArtifact({ ...artifact, id: 'other-kind', kind: 'file' });
      tasks.insertTimelineEvent(delivery);
      tasks.insertTimelineEvent({ ...delivery, id: 'partial-delivery', runId: 'partial-run', metadata: { partial: true } });
      tasks.updateTaskStatus(task.id, 'waiting_approval', 'partial-run');
      tasks.insertTimelineEvent({ ...delivery, id: 'unrelated-run-delivery', runId: 'other-run', createdAt: '2026-12-04T00:00:00.500Z' });
      const request = {
        id: 'former-approval', taskId: task.id, runId: run.id, actionKind: 'system_change',
        summary: '修改工作区文件', payloadPreview: '内部写入参数', status: 'pending', createdAt: first,
      } as const;
      ops.createApproval(request);
      ops.resolveApproval(request.id, 'rejected', '内部操作说明');
      ops.createApproval({ ...request, id: 'still-pending' });
      ops.createApproval({ ...request, id: 'budget-result', actionKind: 'budget_override' });
      ops.resolveApproval('budget-result', 'approved', '{"action":"accept_partial"}');
      ops.createApproval({ ...request, id: 'other-approval', taskId: 'other-task', runId: 'other-run' });
      ops.resolveApproval('other-approval', 'approved', null);
      for (let index = 0; index < 105; index += 1) {
        tasks.insertTimelineEvent({
          ...delivery, id: 'message-' + index, runId: null, kind: 'user_message',
          createdAt: new Date(Date.parse(first) + (index + 1) * 1000).toISOString(),
        });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/v1/tasks`;
    const headers = { authorization: `Bearer ${token}` };
    const path = (id: string, eventId: string) => `${base}/${id}/deliveries/${encodeURIComponent(eventId)}`;
    const page = await (await fetch(`${base}/${task.id}/events`, { headers })).json() as { events: TimelineEvent[]; hasMore: boolean };
    expect(page.hasMore).toBe(true);
    expect(page.events.some((event) => event.id === delivery.id)).toBe(false);
    const current = await (await fetch(`${base}/${task.id}`, { headers })).json();
    expect(current.events.some((event: TimelineEvent) => event.id === delivery.id)).toBe(false);
    expect(current.previousDelivery).toEqual({ id: delivery.id, runId: run.id });
    expect(current.artifacts.find((artifact: { id: string }) => artifact.id === 'recorded-diff')).toMatchObject({
      diff: { lines: expect.arrayContaining(['+archived snapshot']) },
    });
    const focused = await (await fetch(`${base}/${task.id}?view=focus`, { headers })).json();
    expect(focused.previousDelivery).toEqual(current.previousDelivery);
    const focusedDiff = focused.artifacts.find((artifact: { id: string }) => artifact.id === 'recorded-diff');
    expect(focusedDiff).toMatchObject({ runId: run.id, diffDeferred: true });
    expect(focusedDiff.diff).toBeUndefined();
    expect(focused.artifacts.some((artifact: { id: string }) => artifact.id === 'unrelated-run-diff')).toBe(false);
    const diffUrl = (id: string) => `${base}/${task.id}/diffs/${id}`;
    expect((await fetch(diffUrl('recorded-diff'))).status).toBe(401);
    const parsedDiff = await fetch(diffUrl('recorded-diff'), { headers });
    expect(parsedDiff.status).toBe(200);
    expect(parsedDiff.headers.get('cache-control')).toBe('no-store');
    expect(await parsedDiff.json()).toMatchObject({
      id: 'recorded-diff', diff: { lines: expect.arrayContaining(['+archived snapshot']) },
    });
    for (const id of ['other-diff', 'unrelated-run-diff', 'other-kind', 'missing']) {
      expect((await fetch(diffUrl(id), { headers })).status).toBe(404);
    }
    const changes = await fetch(`${base}/${task.id}/changes`, { headers });
    expect(changes.status).toBe(200);
    const { artifacts } = await changes.json();
    expect(artifacts.some((artifact: { id: string }) => artifact.id === 'unrelated-run-diff')).toBe(false);
    expect(artifacts.find((artifact: { id: string }) => artifact.id === 'recorded-diff')).toMatchObject({
      diff: { files: [{ path: 'check.txt', add: 1, del: 1 }], lines: [] },
    });
    expect(current.approvalHistory).toEqual([{
      id: 'former-approval', runId: run.id, summary: '修改工作区文件', status: 'rejected',
      resolutionNote: '内部操作说明', resolvedAt: expect.any(String),
    }]);
    expect((await fetch(path(task.id, delivery.id))).status).toBe(401);

    const original = await fetch(path(task.id, delivery.id), { headers });
    expect(original.status).toBe(200);
    expect(original.headers.get('cache-control')).toBe('no-store');
    expect(await original.json()).toEqual({
      id: delivery.id, taskId: task.id, runId: run.id, content: delivery.content, partial: false,
    });

    const partial = await fetch(path(task.id, 'partial-delivery'), { headers });
    expect(partial.status).toBe(200);
    expect(await partial.json()).toMatchObject({ partial: true, runId: 'partial-run' });
    for (const url of [path('other-task', delivery.id), path(task.id, 'message-0'), path(task.id, 'unrelated-run-delivery')]) {
      expect((await fetch(url, { headers })).status).toBe(404);
    }
    const partialId = 'budget-accepted:partial-run';
    tasks.insertTimelineEvent({ ...delivery, id: partialId, runId: 'partial-run',
      createdAt: '2026-12-04T00:00:01.500Z', metadata: { partial: true } });
    tasks.updateTaskStatus(task.id, 'completed', 'partial-run');
    const completed = await (await fetch(`${base}/${task.id}`, { headers })).json();
    expect(completed.events.some((event: TimelineEvent) => event.id === partialId)).toBe(false);
    expect(completed.acceptanceRunId).toBeNull();
    expect(completed.currentDelivery).toEqual({ id: partialId, runId: 'partial-run' });

    const failedRunId = 'failed-without-replay-inputs';
    tasks.insertRun({ ...run, id: failedRunId, status: 'failed' });
    tasks.updateTaskStatus(task.id, 'failed', failedRunId);
    const refusedReplay = await fetch(`${base}/${task.id}/reopen`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedFailedRunId: failedRunId, requireRoutedReplay: true }),
    });
    expect(refusedReplay.status).toBe(409);
    expect(await refusedReplay.json()).toMatchObject({ error: 'retry_inputs_unavailable' });
    expect(tasks.getTask(task.id)?.activeRunId).toBe(failedRunId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(root, { recursive: true, force: true });
  }
});
