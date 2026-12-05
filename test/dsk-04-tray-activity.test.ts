import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { formatTrayActivity, startTrayActivity } from '../desktop/src/tray-activity.js';
import { TaskSchema, type DesktopActivity } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { cuaLeaseKey } from '../server/src/mcp/cua-service.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

describe('desktop tray activity', () => {
  it('returns only current counts and CUA occupation to an authenticated desktop', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-tray-'));
    const token = randomUUID();
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: token });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const { server } = createApiServer({
      config, tx, tasks, ops, projects: new ProjectRepository(tx), executors: new ExecutorRegistry(), sse: new SseHub(),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: `Bearer ${token}` };
    const url = origin + '/v1/ops/desktop-activity';
    const snapshot = async () => {
      const response = await fetch(url, { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      return response.json();
    };
    const at = new Date().toISOString();
    const seed = (name: string, running: boolean) => {
      const task = TaskSchema.parse({ id: name, title: 'private task title', intent: 'private intent',
        clarifiedGoal: null, projectId: null, executorId: 'pi', status: 'queued', workspaceMode: { kind: 'none' },
        mergedAt: null, activeRunId: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: at, updatedAt: at });
      const runId = `run-${name}`;
      tasks.insertTask(task);
      tasks.writeAheadQueuedRun(task, runId);
      if (running) expect(tasks.claimQueuedRun(task.id, runId)).toBe(true);
      return { task, runId };
    };
    const park = (name: string, budget = false) => {
      const { task, runId } = seed(name, true);
      tasks.finishRun(runId, 'waiting_approval', null, null);
      tasks.updateTaskStatus(task.id, budget ? 'waiting_continue' : 'waiting_approval', runId);
      ops.createApproval({ id: 'approval-' + name, taskId: task.id, runId,
        actionKind: budget ? 'budget_override' : 'shell_exec', summary: 'private operation',
        payloadPreview: '{}', status: 'pending', createdAt: at });
      return { task, runId };
    };
    try {
      expect((await fetch(url)).status).toBe(401);
      expect(await snapshot()).toEqual({ runningTasks: 0, pendingApprovals: 0, cuaOccupied: false });
      seed('queued', false);
      seed('running', true);
      park('approval');
      park('budget', true);
      const stale = park('stale');
      tasks.updateTaskStatus(stale.task.id, 'completed', null);
      ops.setKv(cuaLeaseKey, { token: randomUUID(), runId: 'run-running', serverPid: process.pid, proxy: 'starting' });
      expect(await snapshot()).toEqual({ runningTasks: 1, pendingApprovals: 2, cuaOccupied: true });
      expect((await (await fetch(origin + '/v1/approvals', { headers })).json()).approvals).toHaveLength(2);

      ops.resolveApproval('approval-approval', 'approved', null);
      tasks.updateTaskStatus('running', 'completed', null);
      ops.deleteKv(cuaLeaseKey);
      expect(await snapshot()).toEqual({ runningTasks: 0, pendingApprovals: 1, cuaOccupied: false });
      await fetch(origin + '/internal/drain', { method: 'POST', headers });
      expect((await fetch(url, { headers })).status).toBe(503);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('polls without a renderer, clears stale data, and discards reads interrupted by wake or quit', async () => {
    const token = randomUUID();
    const busy = { runningTasks: 2, pendingApprovals: 1, cuaOccupied: true };
    const idle = { runningTasks: 0, pendingApprovals: 0, cuaOccupied: false };
    let responseBody = busy;
    let mode: 'available' | 'hold' | 'old-server' | 'redirect' = 'available';
    let reads = 0;
    let interrupted = 0;
    let forwarded = 0;
    let invalidRequests = 0;
    const server = createServer((request, response) => {
      if (request.url === '/redirect-target') {
        forwarded++;
        response.writeHead(404).end();
        return;
      }
      if (request.url !== '/v1/ops/desktop-activity' || request.headers.authorization !== `Bearer ${token}`) {
        invalidRequests++;
        response.writeHead(401).end();
        return;
      }
      reads++;
      if (mode === 'hold') {
        response.on('close', () => interrupted++);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{');
      } else if (mode === 'old-server') {
        response.writeHead(404).end();
      } else if (mode === 'redirect') {
        response.writeHead(302, { location: '/redirect-target' }).end();
      } else {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(responseBody));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = { apiBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiToken: token };
    const updates: Array<DesktopActivity | null> = [];
    const tray = startTrayActivity(endpoint, (activity) => updates.push(activity));
    try {
      await vi.waitFor(() => expect(updates).toEqual([busy]));
      await vi.waitFor(() => expect(reads).toBe(2), { timeout: 3_500 });
      expect(updates).toEqual([busy]);

      mode = 'hold';
      tray.refresh();
      await vi.waitFor(() => expect(reads).toBe(3));
      mode = 'old-server';
      tray.refresh();
      await vi.waitFor(() => expect(interrupted).toBe(1));
      await vi.waitFor(() => expect(updates).toEqual([busy, null]));

      mode = 'available';
      responseBody = idle;
      tray.refresh();
      await vi.waitFor(() => expect(updates).toEqual([busy, null, idle]));
      mode = 'redirect';
      tray.refresh();
      await vi.waitFor(() => expect(updates).toEqual([busy, null, idle, null]));
      expect(forwarded).toBe(0);

      mode = 'hold';
      tray.refresh();
      await vi.waitFor(() => expect(reads).toBe(7));
      await vi.waitFor(() => expect(interrupted).toBe(2), { timeout: 4_000 });
      tray.refresh();
      await vi.waitFor(() => expect(reads).toBe(8));
      tray.stop();
      await vi.waitFor(() => expect(interrupted).toBe(3));
      expect(updates).toEqual([busy, null, idle, null]);
      expect(invalidRequests).toBe(0);
    } finally {
      tray.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);

  it('shows the three current states together and distinguishes remote and unavailable scopes', () => {
    const busy = { runningTasks: 2, pendingApprovals: 1, cuaOccupied: true };
    expect(formatTrayActivity(busy, false)).toEqual({
      title: 'Pegas · 桌面操控中', status: '2 运行中 · 1 待审批 · 桌面操控中',
    });
    expect(formatTrayActivity(busy, true).title).toBe('Pegas · 远端桌面操控中');
    expect(formatTrayActivity({ ...busy, cuaOccupied: false }, true).status).toBe('远端 · 2 运行中 · 1 待审批 · 桌面操控空闲');
    expect(formatTrayActivity({ ...busy, cuaOccupied: false }, false).title).toBe('Pegas · 1 待审批');
    expect(formatTrayActivity({ ...busy, cuaOccupied: false, pendingApprovals: 0 }, false).title).toBe('Pegas · 2 运行中');
    expect(formatTrayActivity(null, true)).toEqual({ title: 'Pegas · 状态未知', status: '远端状态暂不可用' });
  });
});
