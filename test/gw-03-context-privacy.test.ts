import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '@pegas/contracts';
import { assertTaskTransitionAllowed, handleExtendedRoutes } from '../server/src/api/routes-tasks.js';
import { createApiServer, type ServerDeps } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { ContextAssembler } from '../server/src/domain/context-assembler.js';
import type { HttpError } from '../server/src/domain/errors.js';
import { MemoryService } from '../server/src/domain/memory-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { buildCliTaskPrompt } from '../server/src/executor/adapters/cli-subprocess-adapter.js';
import { SessionPrivacyRedactor } from '../server/src/llm/privacy-redact.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function createRouteEnv(options?: { omitMemoryService?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'pegas-p0-guards-'));
  dirs.push(dir);
  const config = loadConfig({ PEGAS_HOME: dir, PEGAS_API_TOKEN: 'p0-test-token', PEGAS_PORT: '0' });
  const tx = new TransactionManager(config.dbPath);
  const masker = new PrivacyMasker();
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, masker);
  const memories = new MemoryRepository(tx);
  const ops = new OpsRepository(tx);
  const memoryService = new MemoryService(memories, masker, config.memoryDir, config.projectsDir);
  const executors = new ExecutorRegistry();
  executors.register(new MockExecutorAdapter());
  const deps: ServerDeps = {
    config,
    tx,
    projects,
    tasks,
    memories,
    ...(options?.omitMemoryService ? {} : { memoryService }),
    ops,
    executors,
    sse: new SseHub(),
  };

  const invoke = async (method: string, pathWithQuery: string, body: unknown = {}) => {
    let statusCode = 0;
    let rawBody = '';
    const req = { method, url: pathWithQuery } as IncomingMessage;
    const res = {
      writeHead(code: number) {
        statusCode = code;
        return res;
      },
      end(chunk?: string) {
        rawBody = chunk ?? '';
        return res;
      },
    } as unknown as ServerResponse;
    const handled = await handleExtendedRoutes(
      req,
      res,
      new URL(pathWithQuery, 'http://localhost'),
      deps,
      async () => body,
    );
    return { handled, statusCode, json: rawBody ? JSON.parse(rawBody) : null };
  };

  return { dir, tx, tasks, memories, memoryService, deps, invoke };
}

function insertTaskWithStatus(tasks: TaskRepository, id: string, status: Task['status']): void {
  const now = new Date().toISOString();
  tasks.insertTask({
    id,
    projectId: null,
    title: `Task ${id}`,
    intent: 'Test state transition guard',
    clarifiedGoal: 'Test state transition guard',
    workspaceMode: { kind: 'none' },
    workerProfile: 'general',
    executionMode: 'standard',
    executorId: 'mock',
    status,
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: 'run-1',
    createdAt: now,
    updatedAt: now,
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it.each(['send', 'auto'] as const)('redacts full historical messages before the chat history limit (%s)', async (entry) => {
  const { tx, tasks, deps } = createRouteEnv();
  const historicalKey = 'HISTORY_PEM_BODY_' + 'C'.repeat(670);
  const openKey = 'UNFINISHED_PEM_BODY_' + 'D'.repeat(40);
  const urlSecret = 'HISTORY_URL_BODY_' + 'Y'.repeat(600);
  const historyApiKey = 'test_' + 'sk_' + 'H'.repeat(25);
  const currentApiKey = 'test_' + 'sk_' + 'K'.repeat(25);
  const prompts: string[] = [];
  const routerPrompts: string[] = [];
  const upstreamDiagnostic = 'opaque upstream diagnostic ' + 'T'.repeat(32);
  let providerStatus = 200;
  const gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString()) as { messages: Array<{ content: string }> };
    if (request.messages[0]?.content.startsWith('Classify the newest message')) {
      routerPrompts.push(request.messages[1]!.content);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ action: 'chat', confidence: 0.99 }) } }] }));
    }
    prompts.push(request.messages.map((message) => message.content).join('\n'));
    res.writeHead(providerStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(providerStatus === 200
      ? { choices: [{ message: { content: '正常答复' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } }
      : { error: upstreamDiagnostic }));
  });
  const model = await listen(gateway);
  const settings = new SettingsService(deps.ops, { PEGAS_LLM_BASE_URL: model });
  const { server } = createApiServer({ ...deps, config: { ...deps.config, piRpcBinary: process.execPath }, settings });
  try {
    const api = await listen(server);
    const seed = (id: string, content: string, day: number, metadata: Record<string, unknown> = {}) => tasks.insertTimelineEvent({
      id, content, taskId: null, runId: null, sourceChannel: 'web', externalMessageId: null, kind: 'user_message',
      steerConsumedByRunId: null, metadata, createdAt: `2020-01-0${day}T00:00:00.000Z`,
    });
    seed('history-closed', ['历史上下文', '-----BEGIN' + ' TEST PRIVATE KEY-----', historicalKey,
      '-----END' + ' TEST PRIVATE KEY-----', '凭据后的可用上下文'].join('\n'), 1);
    seed('history-open', ['未闭合私钥前的上下文', '-----BEGIN' + ' PRIVATE KEY-----', openKey].join('\n'), 2);
    seed('history-url', '链接前的上下文 ' + historyApiKey + ' https://sample-user:' + urlSecret + '@example.invalid/notes', 3);
    seed('superseded', '历史上已替换的指令', 4, { supersededByEventId: 'current' });
    seed('current', '仍然适用的旧消息', 5);
    const send = async (text: string) => {
      const response = await fetch(api + '/v1/messages', {
        method: 'POST', headers: { authorization: 'Bearer ' + deps.config.apiToken, 'content-type': 'application/json' },
        body: JSON.stringify({ text, mode: entry === 'auto' ? 'auto' : 'chat' }), signal: AbortSignal.timeout(5_000),
      });
      expect(response.status).toBe(200);
      return response.json();
    };

    const success = await send('现在这一条 ' + currentApiKey);
    expect(success).toMatchObject({ reply: '正常答复' });
    expect(tasks.getTimelineEventById(success.replyEventId)?.content).toBe('正常答复');
    const prompt = prompts[0]!;
    expect.soft(prompt.includes('HISTORY_PEM_BODY_')).toBe(false);
    expect.soft(prompt.includes(openKey)).toBe(false);
    expect.soft(prompt.includes('HISTORY_URL_BODY_')).toBe(false);
    expect.soft(prompt.includes(historyApiKey)).toBe(false);
    expect.soft(prompt.includes(currentApiKey)).toBe(false);
    expect.soft(prompt.includes('凭据后的可用上下文')).toBe(true);
    expect(prompt).toContain('未闭合私钥前的上下文');
    expect(prompt).toContain('现在这一条');
    expect(prompt).toContain('仍然适用的旧消息');
    expect(prompt).not.toContain('历史上已替换的指令');
    if (entry === 'auto') {
      expect(routerPrompts).toHaveLength(1);
      expect.soft(routerPrompts[0]!.includes('HISTORY_URL_BODY_')).toBe(false);
      expect.soft(routerPrompts[0]!.includes('HISTORY_PEM_BODY_')).toBe(false);
      expect.soft(routerPrompts[0]!.includes(openKey)).toBe(false);
      expect.soft(routerPrompts[0]!.includes(historyApiKey)).toBe(false);
      expect.soft(routerPrompts[0]!.includes(currentApiKey)).toBe(false);
      expect(routerPrompts[0]).toContain('链接前的上下文');
      const storedTrace = JSON.stringify(tasks.getTimelineEventById(success.replyEventId)?.metadata.routerTrace);
      expect.soft(storedTrace.includes(historyApiKey) || storedTrace.includes(currentApiKey)).toBe(false);
    }
    expect(tasks.getTimelineEventById('history-closed')?.content.includes(historicalKey)).toBe(true);

    providerStatus = 503;
    const failure = await send('第二次请求');
    expect.soft(failure.reply.includes(upstreamDiagnostic)).toBe(false);
    expect.soft(failure.reply.includes('模型暂时未能回复')).toBe(true);
    expect(tasks.getTimelineEventById(failure.replyEventId)?.content).toBe(failure.reply);
    expect(tx.db.prepare("SELECT COUNT(*) AS count FROM usage_records WHERE source = 'chat'").get()).toEqual({ count: 1 });
  } finally {
    await Promise.all([new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => gateway.close(() => resolve()))]);
    tx.close();
  }
});

it('masks newly covered credential formats at live outbound boundaries', () => {
  const fixture = 'AIza' + 'Z'.repeat(35);
  const redactor = new SessionPrivacyRedactor();
  expect(redactor.redact(`Follow-up ${fixture}`)).not.toContain(fixture);
  const { tx, deps } = createRouteEnv();
  try {
    const assembler = new ContextAssembler(deps.config.memoryDir, deps.config.projectsDir, deps.config.artifactsDir, new PrivacyMasker());
    const privateKey = ['-----BEGIN' + ' TEST PRIVATE KEY-----', 'B'.repeat(150), '-----END' + ' TEST PRIVATE KEY-----'].join('\n');
    writeFileSync(join(deps.config.memoryDir, 'manual.md'), 'A'.repeat(1740) + '\n' + privateKey);
    insertTaskWithStatus(deps.tasks, 'boundary-task', 'running');
    const { context } = assembler.assembleAndFreeze({
      task: deps.tasks.getTask('boundary-task')!, runId: 'boundary-run', project: null,
      attachments: [{ path: '/tmp/managed-fixture.txt', originalName: fixture, mimeType: 'text/plain' }],
    });
    expect(context.userPreferences).toContain('[REDACTED_PRIVATE_KEY]');
    const prompt = buildCliTaskPrompt(context);
    expect(prompt).not.toContain(fixture);
    expect(prompt).toContain('/tmp/managed-fixture.txt');
  } finally {
    tx.close();
  }
});

it('masks live follow-up instructions and approval notes before they reach workers', async () => {
  const { dir, tx, tasks, memories, deps } = createRouteEnv();
  const fixture = 'AIza' + 'Z'.repeat(35);
  const finish = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const instructions: string[] = [];
  const approvalNotes: Array<string | undefined> = [];
  const executors = new ExecutorRegistry();
  executors.register({
    id: 'mock',
    async healthCheck() { return { ok: true }; },
    async startRun() {
      return {
        pgid: null,
        async *events() {
          ready.resolve();
          await finish.promise;
          yield { type: 'completed', summary: 'Finished' };
        },
        async steer(instruction) { instructions.push(instruction); },
        async resolveApproval(_id, _decision, note) { approvalNotes.push(note); },
        async cancel() { finish.resolve(); },
      };
    },
  });
  const bridge = new LocalBridgeServer(join(dir, 'bridge.sock'), dir, memories, tasks);
  const manager = new RunManager(
    deps.config, deps.projects, tasks, deps.ops, executors, deps.sse,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, bridge,
  );
  insertTaskWithStatus(tasks, 'live-boundary', 'queued');
  const run = manager.startRun(tasks.getTask('live-boundary')!, 'run-1');
  try {
    await Promise.race([ready.promise, run.then(() => { throw new Error('Run finished before the worker started.'); })]);
    expect(await manager.steer('live-boundary', `Follow up using ${fixture}`)).toBe(true);
    expect(await manager.resolveApproval('live-boundary', 'approval-fixture', 'approved', `Approval note ${fixture}`)).toBe(true);
    expect(instructions).toHaveLength(1);
    expect(instructions[0]).toContain('Follow up using');
    expect(instructions[0]).not.toContain(fixture);
    expect(bridge.pollSteers('live-boundary')).toEqual(instructions);
    expect(approvalNotes).toHaveLength(1);
    expect(approvalNotes[0]).toContain('Approval note');
    expect(approvalNotes[0]).not.toContain(fixture);
  } finally {
    finish.resolve();
    await run;
    await vi.waitFor(() => expect(manager.activeCount()).toBe(0));
    await bridge.close();
    tx.close();
  }
});

describe('P0 PrivacyMasker credential coverage', () => {
  it('masks Google API Key, AWS STS, Slack Token, and Telegram Bot Token', () => {
    const masker = new PrivacyMasker();
    const googleKey = 'AIza' + 'A'.repeat(35);
    const awsSts = 'ASIA' + 'A'.repeat(16);
    const slackToken = ['xoxb', '0'.repeat(12), 'A'.repeat(24)].join('-');
    const telegramToken = ['0'.repeat(9), 'A'.repeat(35)].join(':');

    const input = `g=${googleKey} a=${awsSts} s=${slackToken} t=${telegramToken}`;
    const masked = masker.mask(input);

    expect(masked).not.toContain(googleKey);
    expect(masked).not.toContain(awsSts);
    expect(masked).not.toContain(slackToken);
    expect(masked).not.toContain(telegramToken);
    expect(masked).toContain('[REDACTED_GOOGLE_API_KEY]');
    expect(masked).toContain('[REDACTED_AWS_STS_KEY]');
    expect(masked).toContain('[REDACTED_SLACK_TOKEN]');
    expect(masked).toContain('[REDACTED_TELEGRAM_TOKEN]');

    for (const secret of [googleKey, awsSts, slackToken, telegramToken]) {
      const scan = masker.scanCandidateMemory(`Remember this key: ${secret}`);
      expect(scan.ok).toBe(false);
    }
  });
});

describe('P0 ContextAssembler outbound in-memory masking', () => {
  it('masks secrets in returned in-memory context as well as snapshot on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-p0-ctx-'));
    dirs.push(dir);
    const memoryDir = join(dir, 'memory');
    const projectsDir = join(dir, 'projects');
    const artifactsDir = join(dir, 'artifacts');
    mkdirSync(memoryDir, { recursive: true });
    mkdirSync(join(projectsDir, 'proj-sec'), { recursive: true });

    const googleKey = 'AIza' + 'A'.repeat(35);
    const awsSts = 'ASIA' + 'A'.repeat(16);
    const slackToken = ['xoxb', '0'.repeat(12), 'A'.repeat(24)].join('-');
    const telegramToken = ['0'.repeat(9), 'A'.repeat(35)].join(':');

    writeFileSync(join(memoryDir, 'manual.md'), `User manual secret: ${googleKey}`);
    writeFileSync(join(projectsDir, 'proj-sec', 'pinned.md'), `Project STS: ${awsSts}`);

    const now = new Date().toISOString();
    const project: Project = {
      id: 'proj-sec',
      name: 'Security Project',
      description: `Slack: ${slackToken}`,
      workspacePaths: [],
      worktreeBootstrapCmd: null,
      defaultExecutor: 'mock',
      mergePolicy: 'manual',
      allowedConnectionIds: [],
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const task: Task = {
      id: 'task-sec-1',
      projectId: 'proj-sec',
      title: 'Check outbound masking',
      intent: `Notify telegram ${telegramToken}`,
      clarifiedGoal: null,
      workspaceMode: { kind: 'none' },
      workerProfile: 'general',
      executionMode: 'standard',
      executorId: 'mock',
      status: 'running',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: 'run-sec-1',
      createdAt: now,
      updatedAt: now,
    };

    const assembler = new ContextAssembler(memoryDir, projectsDir, artifactsDir, new PrivacyMasker());
    const { context, snapshotPath } = assembler.assembleAndFreeze({ task, runId: 'run-sec-1', project });

    // In-memory context fields must be masked before reaching LLM
    expect(context.userPreferences).toContain('[REDACTED_GOOGLE_API_KEY]');
    expect(context.userPreferences).not.toContain(googleKey);
    expect(context.projectSummary).toContain('[REDACTED_AWS_STS_KEY]');
    expect(context.projectSummary).toContain('[REDACTED_SLACK_TOKEN]');
    expect(context.projectSummary).not.toContain(awsSts);
    expect(context.projectSummary).not.toContain(slackToken);
    expect(context.taskBrief).toContain('[REDACTED_TELEGRAM_TOKEN]');
    expect(context.taskBrief).not.toContain(telegramToken);
    expect(context.sections.manualAndPinned).not.toContain(googleKey);
    expect(context.sections.manualAndPinned).not.toContain(awsSts);
    expect(context.sections.taskAndHistory).not.toContain(telegramToken);
    expect(context.sections.toolsAndMcp).toBe('');
    expect(context.tokenBreakdown.toolsAndMcp).toBe(0);

    // Disk snapshot must also be masked
    const snapText = readFileSync(snapshotPath, 'utf-8');
    expect(snapText).not.toContain(googleKey);
    expect(snapText).not.toContain(awsSts);
    expect(snapText).not.toContain(slackToken);
    expect(snapText).not.toContain(telegramToken);
  });
});
