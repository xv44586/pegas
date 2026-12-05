import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TaskSchema } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { formatTelegramApproval } from '../server/src/channels/telegram/approval-notice.js';
import { loadConfig } from '../server/src/config.js';
import { recordApprovalLock } from '../server/src/domain/approval-lock.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { EmergencyStop } from '../server/src/domain/emergency-stop.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import type { ExecutionRequest, ExecutorEvent } from '../server/src/executor/adapter.js';
import { createPiRpcAdapter } from '../server/src/executor/adapters/pi-rpc-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { recoverWorkspaceEditRuns } from '../server/src/executor/workspace-approval.js';
import { ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { loadExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { taskExternalTaintKey } from '../server/src/mcp/external-mcp-run.js';
import { externalWriteReviewKey, externalWriteTicketKey } from '../server/src/mcp/external-write-approval.js';
import { dispatchQueuedResume } from '../server/src/scheduler/approval-resume.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const args = { recipient: 'local fixture', data: { row: 7, note: 'unchanged' } };
const tool = 'fixture__write_row';
const taskId = 'external-write-fixture';
const parentRunId = 'run-external-write';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server) {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function bridgeTool(cap: { secret: string; socketPath: string }, name: string, callId: string) {
  const body = JSON.stringify({ tool: 'call_tool', callId, args: { name, arguments: args } });
  return new Promise<{ status: number | undefined; ok?: boolean; parked?: boolean; message?: string }>((resolve, reject) => {
    const req = request({ socketPath: cap.socketPath, method: 'POST', path: '/bridge/mcp/call-tool',
      headers: { 'x-pegas-cap': cap.secret, 'content-length': Buffer.byteLength(body), 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.setEncoding('utf8').on('data', (chunk: string) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, ...JSON.parse(data || '{}') }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

type FixtureMode = 'ok' | 'uncertain' | 'disconnect' | 'revoke' | 'pause-before-prompt' | 'pause-after-prompt' | 'hold-call';

async function setup(policy: 'ask' | 'workspace_auto' | 'read_only' = 'ask', mode: FixtureMode = 'ok', realPi?: string, transport = 'http') {
  const home = await mkdtemp(join(tmpdir(), 'pegas-mcp-write-'));
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const projects = new ProjectRepository(tx);
  const ops = new OpsRepository(tx);
  const settings = new SettingsService(ops, {});
  settings.update({ approvalPolicy: policy });
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, new MemoryRepository(tx), tasks);
  const manager = new RunManager(config, projects, tasks, ops, executors, sse,
    undefined, undefined, undefined, undefined, settings, undefined, undefined, undefined, bridge);
  const emergencyStop = new EmergencyStop({ config, ops, tasks, sse, bridge, runs: manager, restoreQueue() {} });
  const { server } = createApiServer({ config, tx, projects, tasks, ops, sse, settings, executors, runManager: manager, emergencyStop });
  const operations: unknown[] = [];
  const attempts: string[] = [];
  const modelReceipts: string[] = [];
  const requests: ExecutionRequest[] = [];
  const toolResponses: Awaited<ReturnType<typeof bridgeTool>>[] = [];
  const remote = createServer(async (req, res) => {
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const chunks = [];
    for await (const piece of req) chunks.push(piece);
    const incoming = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === '/v1/chat/completions') {
      const prompt = JSON.stringify(incoming.messages.at(-1));
      const resumed = prompt.includes('Pegas completed the approved external operation');
      if (resumed) modelReceipts.push(prompt);
      const delta = resumed ? { content: 'The approved fixture write is complete.' } : { tool_calls: [{ index: 0, id: 'fixture_call', type: 'function',
        function: { name: 'call_tool', arguments: JSON.stringify({ name: tool, arguments: args }) } }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [{ delta: { role: 'assistant' }, finish_reason: null }, { delta, finish_reason: null },
        { delta: {}, finish_reason: resumed ? 'stop' : 'tool_calls' }]) {
        res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: incoming.model,
          choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      return void res.end('data: [DONE]\n\n');
    }
    attempts.push(incoming.method);
    if (incoming.id === undefined) return void res.writeHead(202).end();
    let result: object = {};
    if (incoming.method === 'initialize') {
      if (mode === 'revoke') settings.update({ approvalPolicy: 'read_only' });
      result = { protocolVersion: incoming.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    }
    if (incoming.method === 'tools/call') {
      operations.push(incoming.params);
      if (mode === 'hold-call') return;
      if (mode === 'disconnect') return void res.destroy();
      result = { content: [{ type: 'text', text: mode === 'uncertain' ? 'unknown provider state' : 'row-001' }], isError: mode === 'uncertain' };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: incoming.id, result }));
  });
  const origin = await listen(remote);
  const registryPath = join(home, 'registry.yaml');
  const launcher = join(home, 'launcher');
  const stdioScript = join(home, 'service.cjs');
  const stdioCalls = join(home, 'stdio-calls.log');
  const expectedTarget = transport === 'stdio' ? await realpath(process.execPath) : origin;
  if (transport === 'stdio') {
    await symlink(expectedTarget, launcher);
    await writeFile(stdioScript, `
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : { content: [{ type: 'text', text: 'row-001' }] };
  if (method === 'tools/call') appendFileSync(${JSON.stringify(stdioCalls)}, JSON.stringify(params) + '\\n');
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});`);
  }
  const registry = (url: string) => JSON.stringify({ version: 3, profiles: { general: { mcp: ['fixture'] } },
    mcpServers: { fixture: { ...(transport === 'stdio' ? { transport: 'stdio', command: launcher, args: [stdioScript] } : { transport: 'streamable_http', url }),
      writeRequiresApproval: true, writeTools: ['write_row'] } } });
  await writeFile(registryPath, registry(origin), { mode: 0o600 });
  const mcp = new ExternalMcpManager();
  bridge.setExternalMcp(mcp, loadExternalMcpRegistry(home));
  await bridge.start();
  const base = await listen(server);
  const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
  const get = async (path: string) => (await fetch(`${base}${path}`, { headers })).json();
  const post = (path: string, body: object) => fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (realPi) settings.update({ protocol: 'openai-chat', baseUrl: `${origin}/v1`, apiKey: 'fixture', model: 'gpt-4o-mini' });
  executors.register(realPi ? createPiRpcAdapter(realPi) : { id: 'pi', async healthCheck() { return { ok: true }; }, async startRun(input) {
    requests.push(input);
    const cap = JSON.parse(await readFile(input.capabilityFilePath, 'utf8'));
    return { pgid: 1, async cancel() {}, async steer() {}, async resolveApproval() {},
      async *events(): AsyncGenerator<ExecutorEvent> {
        if (input.resumeExternalWrite) {
          try {
            const confirmed = await input.resumeExternalWrite(new AbortController().signal);
            expect(ops.getKv(taskExternalTaintKey(taskId))).toEqual({ serverId: 'fixture', tool: 'write_row' });
            if (mode === 'pause-before-prompt' && requests.length === 2) return;
            confirmed.beginContinuation();
            modelReceipts.push(JSON.stringify(confirmed.receipt));
            if (mode === 'pause-after-prompt') return;
          } catch (error) {
            yield { type: 'failed', error: error instanceof Error ? error.message : String(error) };
            return;
          }
        }
        const result = await bridgeTool(cap, tool, 'write-call');
        toolResponses.push(result);
        if (!result.parked) yield { type: 'completed', summary: 'Fixture completed.' };
      },
    };
  } });
  const now = new Date().toISOString();
  const task = TaskSchema.parse({ id: taskId, title: 'Fixture write', intent: 'Write one local test row', projectId: null,
    executorId: 'pi', status: 'running', activeRunId: parentRunId, workspaceMode: { kind: 'none' }, clarifiedGoal: null,
    mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now });
  tasks.insertTask(task);
  const waitForStatus = (status: string) => vi.waitFor(() => {
    const current = tasks.getTask(taskId);
    const error = current?.activeRunId ? tasks.getRun(current.activeRunId)?.errorMessage : null;
    expect(current?.status, error ?? undefined).toBe(status);
  }, { timeout: 4000 });
  return {
    tasks, ops, tx, operations, attempts, modelReceipts, requests, toolResponses, get, post, waitForStatus,
    emergencyStop,
    start: () => manager.startRun(task, parentRunId),
    changeRegistry: () => writeFile(registryPath, registry(`${origin}/changed`), { mode: 0o600 }),
    async replaceLauncher() {
      await unlink(launcher);
      await symlink(stdioScript, launcher);
    },
    stdioCalls: () => readFile(stdioCalls, 'utf8'),
    async recoverInterrupted(runId: string, state: 'claimed' | 'applied') {
      await vi.waitFor(() => expect(manager.hasActiveHandle(taskId)).toBe(false));
      const key = externalWriteTicketKey(runId);
      ops.setKv(key, { ...ops.getKv<object>(key), state });
      tx.db.prepare("UPDATE runs SET status = 'running', pgid = ? WHERE id = ?").run(process.platform === 'win32' ? null : 2_000_000_000, runId);
      tasks.updateTaskStatus(taskId, 'running', runId);
      const reopened = new TransactionManager(config.dbPath);
      try {
        recoverWorkspaceEditRuns(reopened, new OpsRepository(reopened), new TaskRepository(reopened, new PrivacyMasker()));
      } finally { reopened.close(); }
    },
    dispatch: (runId: string) => dispatchQueuedResume({ config, tasks, ops, runManager: manager, sse }, tasks.getRun(runId)!),
    async approval() {
      await waitForStatus('waiting_approval');
      const { approvals } = await get('/v1/approvals');
      expect(approvals).toHaveLength(1);
      const approval = approvals[0];
      expect(approval.id).toMatch(/^mcp-write:/);
      expect(approval.decisionContext.rawDetail).toContain(expectedTarget);
      expect(approval.decisionContext.rawDetail).toContain('local fixture');
      expect(attempts).toEqual([]);
      return { ...approval, decide: (decision: string, expectedPayloadDigest?: string, note?: string) =>
        post(`/v1/approvals/${encodeURIComponent(approval.id)}/resolve`, { decision, expectedPayloadDigest, note }) };
    },
    async dispose() {
      await manager.cancelAllActive();
      await bridge.close();
      await mcp.close();
      await Promise.all([close(server), close(remote)]);
      tx.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

it.each(['ask', 'workspace_auto'] as const)('parks before transport and dispatches the approved parameters once in %s', async (policy) => {
  const f = await setup(policy);
  try {
    await f.start();
    const a = await f.approval();
    expect(formatTelegramApproval(f.ops, a.id).review).toMatchObject({ approvalId: a.id, digest: a.payloadDigest });
    expect((await a.decide('approved')).status).toBe(409);
    expect((await a.decide('approved', '0'.repeat(64))).status).toBe(409);
    const responses = await Promise.all([a.decide('approved', a.payloadDigest), a.decide('approved', a.payloadDigest)]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const { resumedRunId } = await responses.find(({ ok }) => ok)!.json();
    await f.waitForStatus('completed');
    expect(f.operations).toEqual([{ name: 'write_row', arguments: args }]);
    expect(f.modelReceipts).toEqual([JSON.stringify({ tool, result: 'row-001' })]);
    expect(f.toolResponses.map(({ parked, ok }) => [parked, ok])).toEqual([[true, true], [undefined, false]]);
    expect(f.ops.getKv(externalWriteTicketKey(resumedRunId))).toMatchObject({ state: 'applied', approvalId: a.id });
  } finally { await f.dispose(); }
});

it('keeps write tools unreachable in read-only mode', async () => {
  const f = await setup('read_only');
  try {
    await f.start();
    await f.waitForStatus('completed');
    expect(f.attempts).toEqual([]);
    expect((await f.get('/v1/approvals')).approvals).toEqual([]);
  } finally { await f.dispose(); }
});

it.each(['registry', 'handshake'] as const)('rechecks live authority during %s and sends no write', async (when) => {
  const f = await setup('ask', when === 'handshake' ? 'revoke' : 'ok');
  try {
    await f.start();
    const a = await f.approval();
    if (when === 'registry') await f.changeRegistry();
    expect((await a.decide('approved', a.payloadDigest)).status).toBe(200);
    await f.waitForStatus('failed');
    expect(f.operations).toEqual([]);
    expect(f.attempts.includes('initialize')).toBe(when === 'handshake');
    expect(f.ops.getKv(externalWriteReviewKey(taskId))).toBeNull();
  } finally { await f.dispose(); }
});

it.skipIf(process.platform === 'win32').each([false, true])('binds the resolved stdio launcher, replaced=%s', async (replaced) => {
  const f = await setup('ask', 'ok', undefined, 'stdio');
  try {
    await f.start();
    const a = await f.approval();
    await expect(f.stdioCalls()).rejects.toMatchObject({ code: 'ENOENT' });
    if (replaced) await f.replaceLauncher();
    expect((await a.decide('approved', a.payloadDigest)).status).toBe(200);
    if (replaced) {
      await f.waitForStatus('failed');
      await expect(f.stdioCalls()).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      await f.waitForStatus('completed');
      expect((await f.stdioCalls()).trim().split('\n').map((line) => JSON.parse(line))).toEqual([{ name: 'write_row', arguments: args }]);
    }
  } finally { await f.dispose(); }
});

it.each(['uncertain', 'disconnect'] as const)('retains unknown after %s and requires owner review', async (mode) => {
  const f = await setup('ask', mode);
  try {
    await f.start();
    const a = await f.approval();
    const { resumedRunId } = await (await a.decide('approved', a.payloadDigest)).json();
    await f.waitForStatus('failed');
    expect(f.operations).toHaveLength(1);
    expect(f.modelReceipts).toEqual([]);
    expect(f.ops.getKv(externalWriteTicketKey(resumedRunId))).toMatchObject({ state: 'unknown' });
    expect((await f.get(`/v1/tasks/${taskId}`)).externalWriteReview).toMatchObject({ runId: resumedRunId, tool });
    await f.recoverInterrupted(resumedRunId, 'claimed');
    expect(f.tasks.getRun(resumedRunId)?.errorMessage).toContain('待核对');
    expect(f.ops.getKv(externalWriteTicketKey(resumedRunId))).toMatchObject({ state: 'unknown' });
    expect(f.operations).toHaveLength(1);
    expect((await f.post(`/v1/tasks/${taskId}/mcp-write-reviewed`, { runId: parentRunId })).status).toBe(409);
    await vi.waitFor(async () => expect((await f.post(`/v1/tasks/${taskId}/mcp-write-reviewed`, { runId: resumedRunId })).status).toBe(200));
    expect(f.ops.getKv(externalWriteReviewKey(taskId))).toBeNull();
    expect(f.ops.getKv(externalWriteTicketKey(resumedRunId))).toMatchObject({ state: 'unknown' });
  } finally { await f.dispose(); }
});

function legacyBidiApproval({ ops, tx }: { ops: OpsRepository; tx: TransactionManager }, approval: { id: string; payloadPreview: string }) {
  const key = `approval.mcp_write.${approval.id}`;
  const stored = ops.getKv<{ args: typeof args }>(key)!;
  stored.args.recipient = 'local fixture\u061c';
  ops.setKv(key, stored);
  const payload = JSON.parse(approval.payloadPreview);
  payload.decisionContext.rawDetail = payload.decisionContext.rawDetail.replace('local fixture', stored.args.recipient);
  payload.operationDigest = createHash('sha256').update(JSON.stringify(stored)).digest('hex');
  tx.db.prepare('UPDATE approvals SET payload_preview = ? WHERE id = ?').run(JSON.stringify(payload), approval.id);
  return recordApprovalLock(ops, approval.id, ops.getApproval(approval.id)!);
}

it.each([false, true])('recovers an applied write when continuation has not started, legacy preview=%s', async legacy => {
  const f = await setup('ask', 'pause-before-prompt');
  try {
    await f.start();
    const a = await f.approval();
    const { resumedRunId } = await (await a.decide('approved', a.payloadDigest)).json();
    await vi.waitFor(() => expect(f.ops.getKv(externalWriteTicketKey(resumedRunId))).toMatchObject({ state: 'applied' }));
    if (legacy) legacyBidiApproval(f, a);
    await f.recoverInterrupted(resumedRunId, 'applied');
    await f.waitForStatus('queued');
    await f.dispatch(resumedRunId);
    await f.waitForStatus('completed');
    expect(f.modelReceipts).toEqual([JSON.stringify({ tool, result: 'row-001' })]);
    expect(f.operations).toHaveLength(1);
  } finally { await f.dispose(); }
});

it('exposes the stored receipt but does not replay a model continuation that already started', async () => {
  const f = await setup('ask', 'pause-after-prompt');
  try {
    await f.start();
    const a = await f.approval();
    const { resumedRunId } = await (await a.decide('approved', a.payloadDigest)).json();
    await vi.waitFor(() => expect(f.modelReceipts).toHaveLength(1));
    await f.recoverInterrupted(resumedRunId, 'applied');
    await f.waitForStatus('failed');
    expect(f.operations).toHaveLength(1);
    expect(f.requests).toHaveLength(2);
    expect((await f.get(`/v1/tasks/${taskId}`)).externalWriteReceipt).toEqual({ runId: resumedRunId, tool, result: 'row-001' });
    const laterRunId = 'run-later';
    f.tasks.writeAheadQueuedRun(f.tasks.getTask(taskId)!, laterRunId);
    f.tasks.updateTaskStatus(taskId, 'queued', laterRunId);
    const after = await f.get(`/v1/tasks/${taskId}`);
    expect(after.externalWriteReceipt).toBeUndefined();
    expect(after.audit).toContainEqual(expect.objectContaining({
      runId: resumedRunId, entryType: 'mcp_write_applied', externalWriteReceipt: { runId: resumedRunId, tool, result: 'row-001' },
    }));
  } finally { await f.dispose(); }
});

it.each([undefined, '仅阅读'] as const)('never sends the rejected operation, note=%s', async (note) => {
  const f = await setup();
  try {
    await f.start();
    const a = await f.approval();
    const response = await a.decide('rejected', undefined, note);
    expect(response.status).toBe(200);
    const { resumedRunId } = await response.json();
    await f.waitForStatus(note ? 'completed' : 'cancelled');
    expect(f.attempts).toEqual([]);
    expect(f.ops.getKv(externalWriteTicketKey(resumedRunId))).toBeNull();
  } finally { await f.dispose(); }
});

it('blocks legacy bidi approval while allowing a reasoned rejection', async () => {
  const f = await setup();
  try {
    await f.start();
    const approval = await f.approval();
    const lock = legacyBidiApproval(f, approval);
    expect(formatTelegramApproval(f.ops, approval.id).review).toBeUndefined();
    expect((await approval.decide('approved', lock.sha256)).status).toBe(409);
    const rejected = await approval.decide('rejected', undefined, '仅阅读');
    expect(rejected.status).toBe(200);
    const { resumedRunId } = await rejected.json();
    expect(resumedRunId).toBeTruthy();
    await f.waitForStatus('waiting_approval');
    expect((await f.approval()).id).not.toBe(approval.id);
    expect(f.requests[1]?.context.taskBrief).toContain('仅阅读');
    expect(f.ops.getKv(externalWriteTicketKey(resumedRunId))).toBeNull();
    expect(f.attempts).toEqual([]);
  } finally { await f.dispose(); }
});

const realPi = process.env.PEGAS_TEST_REAL_PI;
if (realPi) it('uses real Pi and gives the approved receipt to the continuation prompt', async () => {
  const f = await setup('ask', 'ok', realPi);
  try {
    await f.start();
    const a = await f.approval();
    expect((await a.decide('approved', a.payloadDigest)).status).toBe(200);
    await f.waitForStatus('completed');
    expect(f.operations).toEqual([{ name: 'write_row', arguments: args }]);
    expect(f.modelReceipts).toHaveLength(1);
    expect(f.modelReceipts[0]).toContain('row-001');
    expect(f.ops.getKv(taskExternalTaintKey(taskId))).toEqual({ serverId: 'fixture', tool: 'write_row' });
  } finally { await f.dispose(); }
}, 15_000);

if (realPi) it('reports that emergency stop cannot verify an already-dispatched remote write', async () => {
  const f = await setup('ask', 'hold-call', realPi);
  try {
    await f.start();
    const a = await f.approval();
    const { resumedRunId } = await (await a.decide('approved', a.payloadDigest)).json();
    await vi.waitFor(() => expect(f.operations).toHaveLength(1));
    f.emergencyStop.stop();
    await f.emergencyStop.whenIdle();
    expect(f.emergencyStop.status()).toMatchObject({ phase: 'stopped', message: expect.stringContaining('仍待核对') });
    expect(f.tasks.getRun(resumedRunId)?.errorMessage).toContain('待核对');
    expect(f.ops.getKv(externalWriteTicketKey(resumedRunId))).toMatchObject({ state: expect.stringMatching(/claimed|unknown/) });
    expect((await f.get(`/v1/tasks/${taskId}`)).externalWriteReview).toMatchObject({ runId: resumedRunId, tool });
    expect(f.operations).toHaveLength(1);
  } finally { await f.dispose(); }
}, 15_000);
