import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { CliSubprocessAdapter } from '../server/src/executor/adapters/cli-subprocess-adapter.js';
import { createDshAdapter, parseDshJsonLine } from '../server/src/executor/adapters/dsh-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const last = '补充确认，分析已经完成。';
const report = '[PEGAS_PROGRESS]{"completed":["阶段结果"],"remaining":[]}[/PEGAS_PROGRESS]';
const longAnswer = `## Router 分析\n\n${'路由与续跑。'.repeat(1500)}\n\n正文末尾。`;
const shortAnswer = '## Router 分析\n\n这里有完整结论。';

it('recognizes committed dsh text without treating thinking as delivery', () => {
  expect(parseDshJsonLine(JSON.stringify({ type: 'text', text: shortAnswer }))).toMatchObject({
    type: 'text_delta', text: shortAnswer,
  });
  expect(parseDshJsonLine('{"type":"thinking","text":"内部推理"}')).toBeNull();
});

it.each([
  { name: 'ordinary stdout', body: shortAnswer, archive: false, final: last, status: 'completed' },
  { name: 'truncated stdout with a compressed session', body: longAnswer, archive: true, final: last, status: 'completed' },
  { name: 'intervention after earlier text', body: shortAnswer, archive: false, final: 'BLOCKED: 请提供目标路径。', status: 'waiting_approval' },
  { name: 'budget pause after earlier text', body: shortAnswer, archive: false, final: report, status: 'waiting_continue' },
])('preserves dsh delivery and terminal semantics via SQLite and HTTP ($name)', async ({ body, archive, final, status }) => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-dsh-delivery-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'test-token', PEGAS_MAX_RUN_STEPS: '3' });
  const tx = new TransactionManager(config.dbPath);
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  executors.register(new CliSubprocessAdapter({
    ...createDshAdapter().getProfile(),
    binary: process.execPath,
    prepareRuntime: undefined,
    buildArgs(req) {
      mkdirSync(req.workingDirectory, { recursive: true });
      const sessionRef = 'session-delivery-fixture';
      const file = join(req.executorStateDir, 'sessions', 'encoded-project', sessionRef, 'session.v4.jsonl.zstd');
      return ['-e', `
        const fs = require('node:fs');
        const path = require('node:path');
        const { zstdCompressSync } = require('node:zlib');
        const ref = ${JSON.stringify(sessionRef)};
        const now = Date.now();
        const message = (text, time) => ({
          type: 'assistant/message', surfaceOp: 'append', time,
          data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '内部推理' }, { type: 'text', text }] } },
        });
        const body = ${JSON.stringify(body)};
        const report = ${JSON.stringify(report)};
        const final = ${JSON.stringify(final)};
        const archive = ${archive};
        if (archive) {
          const file = ${JSON.stringify(file)};
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const log = [
            { type: 'session', version: 4, id: ref, cwd: process.cwd() },
            { type: 'turn/start', time: now - 60000 },
            message('上一轮正文', now - 60000),
            { type: 'turn/end', time: now - 60000, data: { reason: { kind: 'completed' } } },
            { type: 'turn/start', time: now },
            message(report, now), message(body, now),
            { type: 'tool/result', time: now, data: { text: '原始工具结果' } },
            message(final, now),
            { type: 'turn/end', time: now, data: { reason: { kind: 'completed' } } },
          ];
          fs.writeFileSync(file, zstdCompressSync(log.map(x => JSON.stringify(x)).join('\\n') + '\\n'));
        }
        const frames = [
          { type: 'session', sessionId: ref },
          { type: 'text', text: report },
          { type: 'thinking', text: '内部推理' },
          { type: 'text', text: archive ? body.slice(0, 2700) : body, truncated: archive },
          ...[1, 2].flatMap(id => [
            { type: 'tool_start', id: String(id), name: 'read' },
            { type: 'tool_end', id: String(id), output: '原始工具结果' },
          ]),
          { type: 'text', text: final },
          { type: 'final', sessionId: ref, text: final, reason: { kind: 'completed' } },
        ];
        for (const frame of frames) console.log(JSON.stringify(frame));
      `];
    },
  }));
  const runManager = new RunManager(config, projects, tasks, ops, executors, sse);
  const { server } = createApiServer({ config, tx, projects, tasks, ops, executors, runManager, sse });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
    const start = await fetch(base + '/v1/messages', {
      method: 'POST', headers, body: JSON.stringify({ text: '调查 Router', mode: 'task' }),
    });
    expect(start.status).toBe(201);
    const { task } = await start.json();
    await vi.waitFor(() => {
      expect(runManager.activeCount()).toBe(0);
      expect(tasks.getTask(task.id)?.status).toBe(status);
    });

    const timeline = await fetch(base + '/v1/timeline', { headers });
    const { events } = await timeline.json();
    const deliveries = events.filter((event: { kind: string }) => event.kind === 'delivery_card');
    if (status === 'waiting_approval') {
      expect(ops.listPendingApprovals()).toMatchObject([{ actionKind: 'human_intervention' }]);
      expect(deliveries).toHaveLength(0);
    } else if (status === 'waiting_continue') {
      expect(ops.listPendingApprovals()).toMatchObject([{ actionKind: 'budget_override' }]);
      expect(deliveries).toHaveLength(0);
    } else {
      const expected = `${body}\n\n${final}`;
      expect(tasks.listRunsByTask(task.id)[0]?.summary).toBe(expected);
      expect(deliveries).toMatchObject([{ content: expected, runId: task.activeRunId }]);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
});
