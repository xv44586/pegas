import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TimelineEventSchema, type TimelineEvent } from '../packages/contracts/src/index.js';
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

describe('Worker run feedback in the conversation timeline', () => {
  it('shows real start, persists a budget failure, and guards recovery against duplicate requests', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-run-feedback-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'run-feedback-tests', PEGAS_MAX_RUN_USD: '0' });
    const tx = new TransactionManager(config.dbPath);
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    const broadcast = vi.spyOn(sse, 'broadcast');
    const executors = new ExecutorRegistry();
    const allowTool = Promise.withResolvers<void>();
    executors.register({
      id: 'mock',
      async healthCheck() { return { ok: true }; },
      async startRun() {
        return {
          pgid: null,
          async *events() {
            await allowTool.promise;
            yield { type: 'tool_start', callId: 'call-1', toolName: 'read', argsPreview: 'README.md' };
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {},
        };
      },
    });
    executors.register({
      id: 'broken',
      async healthCheck() { return { ok: true }; },
      async startRun() { throw new Error('Worker could not start'); },
    });
    const runManager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });
    const { server } = createApiServer({ config, tx, projects, tasks, ops, executors, runManager, sse });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const request = (path: string, body?: object) => fetch(`${base}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const timeline = async (): Promise<TimelineEvent[]> => {
        const response = await request('/v1/timeline');
        expect(response.status).toBe(200);
        return TimelineEventSchema.array().parse((await response.json()).events);
      };

      const created = await request('/v1/messages', { text: '请创建测试任务', mode: 'task' });
      expect(created.status).toBe(201);
      const { task } = await created.json();
      const runId = task.activeRunId;
      const requestEvent = expect.objectContaining({ kind: 'user_message' });
      const startEvent = expect.objectContaining({ kind: 'run_started', taskId: task.id, runId });
      await vi.waitFor(async () => expect(await timeline()).toEqual([requestEvent, startEvent]));
      expect(broadcast).toHaveBeenCalledWith({ type: 'timeline_updated', eventId: `run-started:${runId}`, taskId: task.id });

      allowTool.resolve();
      const failureEvent = expect.objectContaining({ kind: 'run_failed', taskId: task.id, runId, content: 'Single Run spend ($0.00) reached limit ($0.00).' });
      await vi.waitFor(async () => expect(await timeline()).toEqual([requestEvent, startEvent, failureEvent]));
      expect(broadcast).toHaveBeenCalledWith({ type: 'timeline_updated', eventId: `run-failed:${runId}`, taskId: task.id });
      await vi.waitFor(() => expect(runManager.activeCount()).toBe(0));
      expect(await timeline()).toEqual([requestEvent, startEvent, failureEvent]);
      expect(tasks.listTimelineEvents().map((event) => event.kind)).toEqual(['user_message']);

      const reopenPath = `/v1/tasks/${task.id}/reopen`;
      const retries = await Promise.all([request(reopenPath, { expectedFailedRunId: runId, executorId: 'broken' }), request(reopenPath, { expectedFailedRunId: runId, executorId: 'broken' })]);
      expect(retries.map((response) => response.status).sort()).toEqual([200, 409]);
      const started = (await retries.find((response) => response.ok)!.json()).runId;
      await vi.waitFor(async () => {
        const history = await timeline();
        expect(history).toContainEqual(failureEvent);
        expect(history.filter((event) => event.runId === started)).toEqual([
          expect.objectContaining({ kind: 'run_failed', content: 'Worker could not start' }),
        ]);
      });
      expect(tasks.listRunsByTask(task.id)).toHaveLength(2);
      expect(tasks.getTask(task.id)).toMatchObject({ activeRunId: started, status: 'failed' });
    } finally {
      allowTool.resolve();
      await vi.waitFor(() => expect(runManager.activeCount()).toBe(0));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
