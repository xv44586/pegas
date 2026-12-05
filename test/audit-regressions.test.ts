import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { BriefingService } from '../server/src/domain/briefing-service.js';
import { MemoryService } from '../server/src/domain/memory-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SearchAndUsageService } from '../server/src/domain/search-and-usage.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

describe('Audit P0 Regressions (insertArtifact SQL, >1MB upload, newest-N timeline)', () => {
  it('inserts artifacts with real byte_size & sha256, returns newest-N timeline, and accepts >1MB uploads', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-audit-reg-'));
    try {
      const config = loadConfig({ PEGAS_HOME: tmp, PEGAS_API_TOKEN: 'audit-token', PEGAS_PORT: '0' });
      const tx = new TransactionManager(config.dbPath);
      const projects = new ProjectRepository(tx);
      const masker = new PrivacyMasker();
      const tasks = new TaskRepository(tx, masker);
      const memories = new MemoryRepository(tx, masker);
      const memoryService = new MemoryService(memories, masker, config.memoryDir, config.projectsDir);
      const ops = new OpsRepository(tx);
      const settings = new SettingsService(ops);
      const briefing = new BriefingService(projects, tasks, memories, ops);
      const searchAndUsage = new SearchAndUsageService(tx);
      const sse = new SseHub();
      const executors = new ExecutorRegistry();
      executors.register(new MockExecutorAdapter());
      const runManager = new RunManager({
        stores: { projects, tasks, ops, settings },
        runtime: { config, executors },
        control: { sse },
      });

      // 1. Verify insertArtifact works against real 001_initial.sql schema (byte_size + sha256 NOT NULL)
      const now = new Date().toISOString();
      tasks.insertTask({
        id: 'task-art-1', projectId: null, title: 'Artifact test', intent: 'test', clarifiedGoal: null,
        workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard', executorId: 'mock',
        status: 'completed', mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], activeRunId: null, createdAt: now, updatedAt: now,
      });
      tasks.insertArtifact({
        id: 'art-1', taskId: 'task-art-1', runId: null, kind: 'file', title: 'report.docx',
        filePath: join(tmp, 'report.docx'), mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', createdAt: now,
      });
      expect(tasks.listArtifactsByTask('task-art-1')).toHaveLength(1);

      // 2. Verify listTimelineEvents(3) returns the 3 NEWEST events in chronological order
      for (let i = 1; i <= 6; i += 1) {
        tasks.insertTimelineEvent({
          id: `ev-${i}`, taskId: null, runId: null, sourceChannel: 'web', externalMessageId: null,
          kind: 'user_message', content: `msg-${i}`, steerConsumedByRunId: null, metadata: {},
          createdAt: `2026-11-29T00:00:0${i}.000Z`,
        });
      }
      const newest3 = tasks.listTimelineEvents(3);
      expect(newest3.map((e) => e.content)).toEqual(['msg-4', 'msg-5', 'msg-6']);

      // 3. Verify POST /v1/uploads accepts >1MB payload (1.5MB base64 Office docx)
      let tgReloaded = false;
      const { server } = createApiServer({
        config, tx, projects, tasks, memories, memoryService, ops, settings, briefing, searchAndUsage, executors, runManager, sse,
        onTelegramConfigChanged: () => { tgReloaded = true; },
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;

      try {
        const bigBuf = Buffer.alloc(1_200_000, 0x41);
        const upRes = await fetch(`http://127.0.0.1:${port}/v1/uploads`, {
          method: 'POST',
          headers: { authorization: 'Bearer audit-token', 'content-type': 'application/json' },
          body: JSON.stringify({
            filename: 'spec.docx',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            base64: bigBuf.toString('base64'),
          }),
        });
        expect(upRes.status).toBe(201);
        const upJson = (await upRes.json()) as { attachment: { sizeBytes: number; originalName: string } };
        expect(upJson.attachment.sizeBytes).toBe(1_200_000);
        expect(upJson.attachment.originalName).toBe('spec.docx');

        // 4. Verify PUT /v1/settings/telegram triggers hot-reload hook
        const tgRes = await fetch(`http://127.0.0.1:${port}/v1/settings/telegram`, {
          method: 'PUT',
          headers: { authorization: 'Bearer audit-token', 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true, allowedUserId: '12345' }),
        });
        expect(tgRes.status).toBe(200);
        expect(tgReloaded).toBe(true);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
        tx.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
