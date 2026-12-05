import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { MemoryItemInput, Project, Task } from '@pegas/contracts';
import { createApiServer } from '../server/src/api/server.js';
import { taskExternalTaintKey } from '../server/src/mcp/external-mcp-run.js';
import { bindTelegramTaskAccount, telegramAccount } from '../server/src/channels/telegram/account.js';
import { WorkspaceToolSession } from '../server/src/bridge/workspace-tools.js';
import { createWorkerMemoryTools } from '../server/src/bridge/worker-memory-tools.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { MemoryService } from '../server/src/domain/memory-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { createPiRpcAdapter } from '../server/src/executor/adapters/pi-rpc-adapter.js';
import type { ExecutionRequest } from '../server/src/executor/adapter.js';
import { piRunTools } from '../server/src/executor/adapters/pi-workspace-extension.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

function callBridge(cap: { socketPath: string; secret: string }, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: cap.socketPath, method: 'POST', path, headers: {
      'x-pegas-cap': cap.secret, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
    } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

it.each([false, true])('recalls only authorized content and binds candidates to the live Run, project=%s', async (hasProject) => {
  const root = mkdtempSync(join(tmpdir(), 'pegas-worker-memory-'));
  const home = join(root, 'data');
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'fixture-token', PEGAS_V3_PI_RPC: '1', PEGAS_MAX_RUN_STEPS: '8' });
  const tx = new TransactionManager(config.dbPath);
  const masker = new PrivacyMasker();
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, masker);
  const ops = new OpsRepository(tx);
  const memories = new MemoryRepository(tx);
  const memoryService = new MemoryService(memories, masker, config.memoryDir, config.projectsDir);
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, memories, tasks);
  const executors = new ExecutorRegistry();
  const captured: ExecutionRequest[] = [];
  executors.register({
    id: 'pi', async healthCheck() { return { ok: true }; },
    async startRun(input) {
      captured.push(input);
      let finish!: () => void;
      const stopped = new Promise<void>((resolve) => { finish = resolve; });
      return {
        pgid: null, async *events() { await stopped; }, async cancel() { finish(); }, async steer() {}, async resolveApproval() {},
      };
    },
  });
  const settings = new SettingsService(ops, {}, 'pi');
  const stores = { projects, tasks, ops, memoryService, settings };
  const manager = new RunManager({ stores, runtime: { config, executors, bridge }, control: { sse: new SseHub() } });
  const now = new Date().toISOString();
  const task: Task = {
    id: 'task-memory', projectId: hasProject ? 'project-current' : null, title: 'Recall a fixture', intent: 'Recall a fixture', clarifiedGoal: null,
    workspaceMode: { kind: 'none' }, workerProfile: 'general', executorId: 'pi', status: 'running', mergedAt: null,
    reopenedCount: 0, upstreamTaskIds: [], activeRunId: 'run-memory', createdAt: now, updatedAt: now,
  };
  try {
    await bridge.start();
    for (const id of ['project-current', 'project-other']) {
      const path = join(root, id);
      mkdirSync(path);
      const project: Project = {
        id, name: id, description: '', workspacePaths: [{ alias: 'main', path, isPrimary: true }], worktreeBootstrapCmd: null,
        defaultExecutor: 'pi', mergePolicy: 'manual', allowedConnectionIds: [], archivedAt: null, createdAt: now, updatedAt: now,
      };
      projects.upsert(project);
      const publishedRun = 'run-completed-' + id;
      const old: Task = { ...task, id: 'completed-' + id, projectId: id, title: 'Handoff ' + id, status: 'completed', activeRunId: publishedRun };
      tasks.insertTask(old);
      const secret = 'AIza' + 'B'.repeat(35);
      tasks.insertRun({
        id: publishedRun, taskId: old.id, executorId: 'pi', executionMode: 'standard', status: 'succeeded', pgid: null,
        leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: `Fixture handoff: ${id} ${secret}`, errorMessage: null,
        startedAt: now, finishedAt: now, createdAt: now,
      });
      tasks.insertTimelineEvent({ id: `delivery:${publishedRun}`, taskId: old.id, runId: publishedRun, sourceChannel: 'web',
        kind: 'delivery_card', content: 'Completed handoff.', externalMessageId: null, steerConsumedByRunId: null, metadata: {}, createdAt: now });
    }
    tasks.insertTask(task);
    const base: Omit<MemoryItemInput, 'id' | 'content'> = {
      scope: 'user', projectId: null, tier: 'pinned', category: 'fact', sourceType: 'user_explicit',
      sourceTaskId: null, supersededBy: null, status: 'active', lastRecalledAt: null, createdAt: now, updatedAt: now,
    };
    memories.insert({ ...base, id: 'personal', content: 'Fixture personal guidance' });
    memories.insert({ ...base, id: 'archived', content: 'Fixture expired', expiresAt: '2000-01-01T00:00:00.000Z' });
    memories.insert({ ...base, id: 'pending', content: 'Fixture pending', status: 'candidate' });
    memories.insert({ ...base, id: 'other', content: 'Fixture OTHER', scope: 'project', projectId: 'project-other' });
    memories.insert({ ...base, id: 'current', content: 'Fixture project guidance', scope: 'project', projectId: 'project-current' });
    await manager.startRun(task, 'run-memory');
    tasks.insertTimelineEvent({ id: 'event-request', taskId: task.id, runId: 'run-memory', sourceChannel: 'web',
      kind: 'user_message', content: task.intent, externalMessageId: null, steerConsumedByRunId: null, metadata: {}, createdAt: now });
    const worker = captured[0]!;
    expect(piRunTools(worker)).toContain('pegas_memory');
    expect(worker.memoryTools).toMatchObject({ canPropose: true, hasProject });
    const cap = JSON.parse(readFileSync(worker.capabilityFilePath, 'utf8'));
    const invoke = (operation: string, callId: string, args: object) =>
      callBridge(cap, '/bridge/workspace', { tool: 'pegas_memory', callId, args: { operation, ...args } });
    const found = await invoke('search_memory', 'search', { query: 'fixture' });
    expect(found).toMatchObject({ status: 200, body: { ok: true } });
    expect(found.body.data.items.map((item: { content: string }) => item.content).sort()).toEqual([
      'Fixture personal guidance', ...(hasProject ? ['Fixture project guidance'] : []),
    ]);
    expect((await callBridge(cap, '/bridge/search-memory', { query: 'fixture' })).status).toBe(403);
    expect((await invoke('search_memory', 'search', { query: 'different' })).status).toBe(409);
    expect((await invoke('search_memory', 'bad', { query: '*'.repeat(161) })).status).toBe(400);
    expect((await invoke('propose_memory', 'spoof', { content: 'Fixture memory', category: 'fact', sourceType: 'user_explicit' })).status).toBe(400);
    const related = await invoke('search_tasks', 'history', {});
    const histories = related.body.data.items;
    expect(histories).toHaveLength(hasProject ? 1 : 0);
    if (hasProject) {
      expect(histories[0]).toMatchObject({ id: 'completed-project-current', summary: 'Fixture handoff: project-current [REDACTED_GOOGLE_API_KEY]' });
      expect(ops.getKv(taskExternalTaintKey(task.id))).toMatchObject({ tool: 'search_tasks' });
      tasks.setTaskUiArchived('completed-project-current', true);
      expect((await invoke('search_tasks', 'history', {})).body.data.items).toEqual([]);
    }
    const proposal = { content: 'Retain the sample checksum for fixture changes.', category: 'fact' };
    const proposed = await invoke('propose_memory', 'proposal', proposal);
    expect(proposed.body).toMatchObject({ ok: true, data: { requiresConfirmation: true } });
    const id = proposed.body.data.id;
    expect(await invoke('propose_memory', 'proposal', proposal)).toEqual(proposed);
    expect(memories.getById(id)).toMatchObject({
      status: 'candidate', scope: hasProject ? 'project' : 'user', projectId: task.projectId, sourceTaskId: task.id, sourceEventIds: ['event-request'],
      sourceType: hasProject ? 'external_obs' : 'model_inferred', tier: hasProject ? 'archive' : 'pinned',
    });
    expect(tasks.listAuditByTask(task.id, 10).filter((entry) => entry.entryType === 'memory_proposed')).toHaveLength(1);
    expect((await invoke('search_memory', 'hidden', { query: 'sample checksum' })).body.data.items).toEqual([]);
    memories.tombstoneDelete('personal');
    memories.insert({ ...base, id: 'external', content: 'Fixture outside observation', sourceType: 'external_obs', tier: 'archive' });
    const replayedSearch = await invoke('search_memory', 'search', { query: 'fixture' });
    expect(replayedSearch.body.data.items.map((item: { content: string }) => item.content).sort()).toEqual([
      'Fixture outside observation', ...(hasProject ? ['Fixture project guidance'] : []),
    ]);
    expect(ops.getKv(taskExternalTaintKey(task.id))).toMatchObject({ tool: hasProject ? 'search_tasks' : 'search_memory' });
    expect((await invoke('propose_memory', 'secret', { content: 'AIza' + 'B'.repeat(35), category: 'fact' })).body)
      .toMatchObject({ ok: false, error: 'memory_candidate_rejected' });
    expect((await invoke('propose_memory', 'tainted-preference', { content: 'Choose the standard summary layout.', category: 'preference' })).body)
      .toMatchObject({ ok: false, error: 'memory_candidate_rejected' });

    settings.update({ approvalPolicy: 'read_only' });
    expect((await invoke('propose_memory', 'proposal', proposal)).body).toMatchObject({ ok: false, error: 'workspace_read_only' });
    expect((await invoke('propose_memory', 'readonly', proposal)).body).toMatchObject({ ok: false, error: 'memory_read_only' });
    expect((await invoke('search_memory', 'last-step', { query: 'fixture' })).body.ok).toBe(true);
    expect((await invoke('search_memory', 'over-budget', { query: 'fixture' })).status).toBe(429);
    expect(tasks.listAuditByTask(task.id, 10).filter((entry) => entry.entryType === 'memory_proposed')).toHaveLength(1);
    await manager.cancel(task.id);
    expect((await invoke('search_memory', 'after-stop', { query: 'fixture' })).status).toBe(401);
  } finally {
    await manager.cancelAllActive();
    await bridge.close();
    tx.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('filters account-scoped and desktop-only work before limiting same-project recall', () => {
  const root = mkdtempSync(join(tmpdir(), 'pegas-memory-telegram-scope-'));
  const tx = new TransactionManager(join(root, 'data.sqlite'));
  try {
    const masker = new PrivacyMasker();
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, masker);
    const ops = new OpsRepository(tx);
    const memory = new MemoryService(new MemoryRepository(tx), masker, root, root);
    const owner = 42;
    const botA = randomUUID();
    const botB = randomUUID();
    let configuredBot = botB;
    const accountA = telegramAccount(botA, owner);
    const accountB = telegramAccount(botB, owner);
    const now = '2026-08-01T01:00:00.000Z';
    const project: Project = {
      id: 'same-project', name: 'Project', description: '', workspacePaths: [], worktreeBootstrapCmd: null,
      defaultExecutor: 'pi', mergePolicy: 'manual', allowedConnectionIds: [], archivedAt: null, createdAt: now, updatedAt: now,
    };
    projects.upsert(project);
    const add = ({ id, completed, source, externalMessageId, binding, latest }: {
      id: string; completed: boolean; source: 'web' | 'telegram' | 'scheduler';
      externalMessageId?: string; binding?: string; latest?: boolean;
    }) => {
      const runId = 'run-' + id;
      const task: Task = {
        id, projectId: project.id, title: id, intent: id, clarifiedGoal: null,
        workspaceMode: { kind: 'none' }, workerProfile: 'general', executorId: 'pi',
        status: completed ? 'completed' : 'running', mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
        activeRunId: runId, createdAt: now, updatedAt: latest ? '2026-08-02T01:00:00.000Z' : now,
      };
      tasks.insertTask(task);
      tasks.insertRun({
        id: runId, taskId: id, executorId: 'pi', executionMode: 'standard', status: completed ? 'succeeded' : 'running',
        pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: completed ? 'Summary of ' + id : null,
        errorMessage: null, startedAt: now, finishedAt: completed ? now : null, createdAt: now,
      });
      tasks.insertTimelineEvent({
        id: 'origin-' + id, kind: 'user_message', taskId: id, runId, content: id, sourceChannel: source,
        externalMessageId: externalMessageId ?? null, steerConsumedByRunId: null, metadata: { taskOrigin: true }, createdAt: now,
      });
      if (completed) tasks.insertTimelineEvent({
        id: 'delivery:' + runId, kind: 'delivery_card', taskId: id, runId, content: 'Summary of ' + id, sourceChannel: source,
        externalMessageId: null, steerConsumedByRunId: null, metadata: {}, createdAt: now,
      });
      if (binding) bindTelegramTaskAccount(ops, task.id, binding);
      return task;
    };
    for (let i = 0; i < 6; i++) {
      add({ id: 'old-bound-' + i, completed: true, source: 'scheduler', binding: accountA, latest: true });
    }
    add({ id: 'desktop-only-result', completed: true, source: 'scheduler', binding: 'desktop-only', latest: true });
    add({ id: 'old-telegram-origin', completed: true, source: 'telegram', externalMessageId: `tg:${owner}:${accountA}:81`, latest: true });
    add({ id: 'invalid-origin', completed: true, source: 'telegram', externalMessageId: `tg:${owner}:${accountB}:broken`, latest: true });
    add({ id: 'allowed-telegram-origin', completed: true, source: 'telegram', externalMessageId: `tg:${owner}:${accountB}:82` });
    add({ id: 'allowed-bound', completed: true, source: 'scheduler', binding: accountB });
    add({ id: 'ordinary', completed: true, source: 'web' });
    const mobile = add({ id: 'mobile-viewer', completed: false, source: 'telegram', externalMessageId: `tg:${owner}:${accountB}:83` });
    const desktop = add({ id: 'desktop-viewer', completed: false, source: 'web' });
    const scheduled = add({ id: 'scheduled-viewer', completed: false, source: 'scheduler', binding: accountB });

    const session = (task: Task) => new WorkspaceToolSession({
      authorize: () => { throw new Error('History recall does not authorize files.'); }, reserve: () => undefined,
      memory: createWorkerMemoryTools({ memory, ops, tasks, projects, task, runId: task.activeRunId!, canPropose: () => false,
        readTelegram: () => ({ enabled: true, botToken: configuredBot, allowedUserId: String(owner) }) }),
    });
    const search = (from: WorkspaceToolSession, query?: string) => from.run({
      tool: 'pegas_memory', callId: 'history', args: { operation: 'search_tasks', ...(query ? { query } : {}) },
    });
    const worker = session(mobile);
    const authorized = search(worker);
    expect(authorized).toEqual({ ok: true, data: { items: [
      { id: 'ordinary', title: 'ordinary', summary: 'Summary of ordinary', finishedAt: now },
      { id: 'allowed-telegram-origin', title: 'allowed-telegram-origin', summary: 'Summary of allowed-telegram-origin', finishedAt: now },
      { id: 'allowed-bound', title: 'allowed-bound', summary: 'Summary of allowed-bound', finishedAt: now },
    ] } });
    expect(search(session(desktop), 'desktop-only-result')).toMatchObject({ ok: true, data: { items: [{ id: 'desktop-only-result' }] } });
    const scheduledWorker = session(scheduled);
    expect(search(scheduledWorker)).toEqual(authorized);

    configuredBot = botA;
    expect(search(worker)).toMatchObject({ ok: false, error: 'memory_telegram_scope_changed' });
    expect(search(scheduledWorker)).toMatchObject({ ok: false, error: 'memory_telegram_scope_changed' });
    configuredBot = botB;
    tasks.updateTimelineExternalMessage('origin-mobile-viewer', `tg:${owner}:${accountB}:broken-viewer`);
    expect(search(worker)).toMatchObject({ ok: false, error: 'memory_telegram_scope_changed' });
  } finally {
    tx.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function confirmInBrowser(api: string, token: string, candidate: string): Promise<void> {
  const executablePath = process.env.PEGAS_TEST_CHROMIUM;
  const root = new URL('../web/', import.meta.url);
  const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright') as typeof import('../server/node_modules/playwright');
  const vitePackage = createRequire(new URL('package.json', root)).resolve('vite/package.json');
  const { createServer: createVite } = await import(new URL('dist/node/index.js', pathToFileURL(vitePackage)).href) as typeof import('../web/node_modules/vite');
  const vite = await createVite({ root: fileURLToPath(root), server: { port: 0, host: '127.0.0.1', proxy: { '/v1': api, '/healthz': api } } });
  await vite.listen();
  try {
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5_000);
      await page.addInitScript((key) => localStorage.setItem('pegas_api_token', key), token);
      await page.goto(vite.resolvedUrls!.local[0]!, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: '记忆与项目' }).click();
      await page.getByRole('button', { name: '待确认' }).click();
      await page.getByText(candidate, { exact: true }).waitFor();
      await page.getByText('助手提议', { exact: true }).waitFor();
      await page.getByRole('button', { name: '来源事项' }).waitFor();
      await page.getByText('确认后用于后续事项').waitFor();
      const confirm = page.getByRole('button', { name: '确认并启用' });
      await confirm.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('status').filter({ hasText: '记忆已生效' }).waitFor();
      await page.getByText('暂无待确认的记忆').waitFor();
      expect(await page.getByRole('button', { name: '待确认' }).evaluate((button) => button === document.activeElement)).toBe(true);
      await page.getByRole('button', { name: '已生效' }).click();
      await page.getByText(candidate, { exact: true }).waitFor();
    } finally {
      await browser.close();
    }
  } finally {
    await vite.close();
  }
}

const realPi = process.env.PEGAS_TEST_REAL_PI;
it.skipIf(!realPi)('saves an unlisted Pi draft, confirms it through authenticated HTTP, and recalls it in a later Run', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pegas-pi-memory-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: realPi });
  const tx = new TransactionManager(config.dbPath);
  const masker = new PrivacyMasker();
  const memories = new MemoryRepository(tx);
  const memoryService = new MemoryService(memories, masker, config.memoryDir, config.projectsDir);
  const projects = new ProjectRepository(tx);
  const tasks = new TaskRepository(tx, masker);
  const ops = new OpsRepository(tx);
  const candidate = 'Fixture huddle notes use the short result format.';
  const faults: unknown[] = [];
  let step = 0;
  const provider = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const last = JSON.stringify(body.messages.at(-1));
      expect(body.stream).toBe(true);
      const names = body.tools.map(({ function: tool }: { function: { name: string } }) => tool.name);
      expect(names.filter((name: string) => name.includes('memory'))).toEqual(['pegas_memory']);
      const memoryTool = body.tools.find(({ function: tool }: { function: { name: string } }) => tool.name === 'pegas_memory');
      expect(memoryTool.function.parameters.properties.operation.enum).toEqual(['search_memory', 'propose_memory']);
      const phase = step++;
      let tool: { name: string; args: object } | undefined;
      if (phase === 0) tool = { name: 'pegas_memory', args: { operation: 'propose_memory', content: candidate, category: 'preference' } };
      if (phase === 1 || phase === 3) tool = { name: 'pegas_memory', args: { operation: 'search_memory', query: 'huddle notes' } };
      expect(phase).toBeLessThan(5);
      if (phase === 1) {
        expect(last).toContain('requiresConfirmation');
        expect(last).not.toContain(candidate);
      }
      if (phase === 2) {
        expect(last).toContain('items');
        expect(last).not.toContain(candidate);
      }
      if (phase === 4) expect(last).toContain(candidate);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: `memory-call-${phase}`, type: 'function',
        function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
        : { role: 'assistant', content: 'Memory verification complete.' };
      const frame = (value: object, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
        id: 'memory-fixture', object: 'chat.completion.chunk', created: 1, model: 'memory-fixture',
        choices: [{ index: 0, delta: value, finish_reason }],
      }) + '\n\n');
      frame(delta, null);
      frame({}, tool ? 'tool_calls' : 'stop');
      res.end('data: [DONE]\n\n');
    } catch (error) {
      faults.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  const providerUrl = await listen(provider);
  const settings = new SettingsService(ops, {
    PEGAS_LLM_MODEL: 'memory-fixture', PEGAS_LLM_BASE_URL: providerUrl + '/v1', PEGAS_LLM_API_KEY: randomUUID(),
  }, 'pi');
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  executors.register(createPiRpcAdapter(realPi));
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, memories, tasks);
  const runManager = new RunManager({ stores: { projects, tasks, ops, settings, memoryService },
    runtime: { config, executors, bridge }, control: { sse } });
  const { server } = createApiServer({ config, tx, ops, projects, tasks, memories, memoryService, settings, sse, executors, runManager });
  try {
    await bridge.start();
    const api = await listen(server);
    const headers = { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json' };
    const sendTask = async (text: string) => {
      const response = await fetch(api + '/v1/messages', { method: 'POST', headers, body: JSON.stringify({ mode: 'task', text }) });
      expect(response.status).toBe(201);
      const result = await response.json() as { task: Task; originEventId: string };
      await vi.waitFor(() => {
        expect(faults).toEqual([]);
        expect(tasks.getTask(result.task.id)?.status).toBe('completed');
      }, { timeout: 7_000 });
      return result;
    };
    const original = await sendTask('Remember our new report preference.');
    const pendingResponse = await fetch(api + '/v1/memories?status=candidate', { headers });
    expect(pendingResponse.status).toBe(200);
    const { items } = await pendingResponse.json() as { items: Array<{ id: string; content: string; status: string }> };
    expect(items).toEqual([expect.objectContaining({ content: candidate, status: 'candidate', sourceTaskId: original.task.id, sourceEventIds: [original.originEventId] })]);
    const pinnedFile = join(config.memoryDir, 'pinned.md');
    if (existsSync(pinnedFile)) expect(readFileSync(pinnedFile, 'utf8')).not.toContain(candidate);
    const confirmPath = api + '/v1/memories/' + items[0]!.id + '/confirm';
    expect((await fetch(confirmPath, { method: 'POST', body: '{}' })).status).toBe(401);
    if (process.env.PEGAS_TEST_CHROMIUM) {
      await confirmInBrowser(api, config.apiToken, candidate);
    } else {
      const confirmed = await fetch(confirmPath, { method: 'POST', headers, body: '{}' });
      expect(confirmed.status).toBe(200);
      await confirmed.arrayBuffer();
    }
    expect(memories.getById(items[0]!.id)?.status).toBe('active');
    expect(readFileSync(pinnedFile, 'utf8')).toContain(candidate);
    await sendTask('Find the earlier report preference.');
    expect(step).toBe(5);
    expect(faults).toEqual([]);
  } finally {
    await runManager.cancelAllActive();
    await bridge.close();
    await close(server);
    await close(provider);
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);
