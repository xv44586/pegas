import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskSchema } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { EmergencyStop } from '../server/src/domain/emergency-stop.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { createPiRpcAdapter } from '../server/src/executor/adapters/pi-rpc-adapter.js';
import { piTaskDirectory } from '../server/src/executor/adapters/pi-rpc-session.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { resolveExecutorStateDir } from '../server/src/executor/run-manager-helpers.js';
import { browserFormForTool, loadExternalMcpRegistry, parseExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { taskExternalTaintKey } from '../server/src/mcp/external-mcp-run.js';
import { externalWriteTicketKey } from '../server/src/mcp/external-write-approval.js';
import { browserFormArgs, type RegisteredBrowserForm } from '../server/src/mcp/playwright-form-config.js';
import { preparePlaywrightForm, submitPlaywrightForm } from '../server/src/mcp/playwright-form-submit.js';
import { postPlaywrightForm } from '../server/src/mcp/playwright-page-policy.js';
import { PlaywrightRuntime } from '../server/src/mcp/playwright-runtime.js';
import { PlaywrightProfile, browserProfileLeaseKey } from '../server/src/mcp/playwright-profile.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const network = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn(), request: vi.fn() }));
vi.mock('node:dns/promises', async original => ({ ...await original<object>(), lookup: network.lookup }));
vi.mock('node:https', async original => ({ ...await original<object>(), get: network.get, request: network.request }));

const origin = 'https://forms.example.test';
const form: RegisteredBrowserForm = {
  id: 'note', page: `${origin}/entry`, action: `${origin}/create`, formId: 'record',
  accountMarkerId: 'account', accountMarkerText: 'fixture account A', accountLabel: '隔离验收账号',
  fields: ['subject', 'message'], authCookies: ['express:sess'], csrfField: '_csrf', accepted: { status: 303, location: `${origin}/receipt` },
};
const fields = { subject: '测试 标题 +&', message: 'line 1\nline 2 \u2603' };
const signal = new AbortController().signal;
const claims: string[] = [];
const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
const lookedUp: string[] = [];
const getHeaders: string[] = [];
let status = 303;
let redirect = '/receipt';
let dropResponse = false;
let holdResponse = false;
const originalHtml = '<p id="account">fixture account A</p><form id="record" method="post" action="/create"><input name="subject" maxlength="80" required>'
  + '<textarea name="message" required></textarea><input type="hidden" name="_csrf" value="fixture-anti-forgery">'
  + '<button type="submit">Send</button></form>';
let html = originalHtml;

function respond(receive: (message: PassThrough) => void, code: number, headers: Record<string, string>, body = '') {
  const message = Object.assign(new PassThrough(), { statusCode: code, headers });
  receive(message);
  message.end(body);
}

beforeEach(() => {
  status = 303;
  redirect = '/receipt';
  dropResponse = false;
  holdResponse = false;
  html = originalHtml;
  sent.length = getHeaders.length = claims.length = lookedUp.length = 0;
  network.lookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  network.get.mockReset().mockImplementation((_url, options, receive) => {
    getHeaders.push(options.headers.cookie);
    queueMicrotask(() => respond(receive, 200, { 'content-type': 'text/html' }, html));
    return new EventEmitter();
  });
  network.request.mockReset().mockImplementation((url: URL, options, receive) => Object.assign(new EventEmitter(), {
    end(body: Buffer) {
      options.lookup(url.hostname, {}, (_err: unknown, address: string) => lookedUp.push(address));
      sent.push({ url: url.href, headers: options.headers, body: body.toString() });
      if (holdResponse) {
        options.signal.addEventListener('abort', () => this.emit('error', options.signal.reason), { once: true });
        return;
      }
      queueMicrotask(() => {
        if (dropResponse) this.emit('error', new Error('Fixture disconnected'));
        else respond(receive, status, { location: redirect }, 'Never relay application HTML or secrets');
      });
    },
  }));
});

afterEach(() => vi.clearAllMocks());

it('registers only exact same-origin forms and declared business strings', () => {
  const { id, ...entry } = form;
  const registry = parseExternalMcpRegistry(JSON.stringify({ version: 3,
    playwright: { forms: { [id]: entry, offsite: { ...entry, action: 'https://other.example.test/write' },
      local: { ...entry, action: 'https://127.0.0.1/write' },
      overwrite: { ...entry, fields: ['_csrf'] } } }, profiles: { general: { mcp: ['pegas-browser-profile'] } },
  }));
  const server = registry.servers.get('pegas-browser-profile')!;
  expect(server.config.writeTools).toEqual(['submit_note']);
  expect(server.config.readTools).toEqual([]);
  expect(browserFormForTool(server, 'submit_note')).toEqual(form);
  expect(browserFormArgs(form, fields)).toEqual(fields);
  expect(() => browserFormArgs(form, { ...fields, url: origin })).toThrow();
  expect(() => browserFormArgs(form, { ...fields, message: '\u0000' })).toThrow();
});

it('pins the POST connection and neither follows redirects nor permits mixed public/private answers', async () => {
  const body = Buffer.from('subject=example');
  redirect = 'https://other.example.test/receipt';
  await expect(postPlaywrightForm(form, body, 'session=fixture', signal, () => claims.push('claim'))).rejects.toThrow('form receipt');
  expect(claims).toEqual(['claim']);
  expect(lookedUp).toEqual(['93.184.216.34']);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ url: form.action, headers: { origin, referer: form.page, cookie: 'session=fixture' }, body: body.toString() });
  network.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]);
  await expect(postPlaywrightForm(form, body, 'session=fixture', signal, () => claims.push('unexpected'))).rejects.toThrow('public addresses');
  expect(claims).toEqual(['claim']);
  expect(sent).toHaveLength(1);
});

it.skipIf(process.platform === 'win32')('keeps an owner-only proof key across new services and rejects broader permissions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pegas-browser-proof-key-'));
  const tx = new TransactionManager(join(home, 'fixture.sqlite'));
  try {
    const runtime = new PlaywrightRuntime(home);
    const ops = new OpsRepository(tx);
    const key = new PlaywrightProfile(home, runtime, ops).submissionProofKey;
    expect(new PlaywrightProfile(home, runtime, ops).submissionProofKey.equals(key)).toBe(true);
    await chmod(join(home, 'browser-submission.key'), 0o644);
    expect(() => new PlaywrightProfile(home, runtime, ops).submissionProofKey).toThrow('owner-only');
  } finally {
    tx.close();
    await rm(home, { recursive: true, force: true });
  }
});

const executablePath = process.env.PEGAS_TEST_CHROMIUM;
async function withProfile(test: (profile: PlaywrightProfile, fixture: {
  home: string; tx: TransactionManager; ops: OpsRepository; runtime: PlaywrightRuntime;
}) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'pegas-browser-form-'));
  const tx = new TransactionManager(join(home, 'fixture.sqlite'));
  const ops = new OpsRepository(tx);
  const runtime = new PlaywrightRuntime(home);
  vi.spyOn(runtime, 'executable').mockResolvedValue(executablePath!);
  const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright');
  vi.spyOn(runtime, 'launchProfile').mockImplementation(async directory => ({
    // Isolated fixture credentials use Playwright's test keychain and a denied egress path.
    context: await chromium.launchPersistentContext(directory, { executablePath, headless: true, timeout: 5000, chromiumSandbox: true,
      javaScriptEnabled: false, serviceWorkers: 'block', proxy: { server: 'http://127.0.0.1:9', bypass: '<-loopback>' } }),
    async cleanup() {},
  }));
  const profile = new PlaywrightProfile(home, runtime, ops);
  try {
    await profile.use('login-fixture', signal, async context => {
      const cookie = { domain: 'forms.example.test', path: '/', expires: Math.floor(Date.now() / 1000) + 3600, secure: true };
      await context.addCookies([{ ...cookie, name: 'express:sess', value: 'account-a-fixture', httpOnly: true },
        { ...cookie, name: 'view', value: '1' }]);
    });
    await test(profile, { home, tx, ops, runtime });
    expect(ops.getKv(browserProfileLeaseKey)).toBeNull();
  } finally {
    try { await profile.close(); }
    finally {
      tx.close();
      await rm(home, { recursive: true, force: true });
    }
  }
}

const piBinary = process.env.PEGAS_TEST_REAL_PI;
if (executablePath && piBinary) it.each(['accepted', 'uncertain', 'desktop reopened', 'read-only', 'revoked', 'emergency stop', 'model and session changed'] as const)(
  'binds a real Pi approval to native browser submission, %s', async outcome => {
  await withProfile(async (profile, { home, tx, ops, runtime }) => {
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
    const taskId = 'browser-submit-fixture';
    const tool = 'pegas-browser-profile__submit_note';
    const { id, ...entry } = form;
    await writeFile(join(home, 'registry.yaml'), JSON.stringify({ version: 3, playwright: { forms: { [id]: entry } },
      profiles: { general: { mcp: ['pegas-browser-profile'] } } }), { mode: 0o600 });
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const projects = new ProjectRepository(tx);
    const sse = new SseHub();
    const settings = new SettingsService(ops, {});
    const executors = new ExecutorRegistry();
    executors.register(createPiRpcAdapter(piBinary));
    const mcp = new ExternalMcpManager(runtime, profile);
    const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, new MemoryRepository(tx), tasks);
    bridge.setExternalMcp(mcp, loadExternalMcpRegistry(home), () => loadExternalMcpRegistry(home));
    const manager = new RunManager(config, projects, tasks, ops, executors, sse,
      undefined, undefined, undefined, undefined, settings, undefined, undefined, undefined, bridge);
    const emergencyStop = new EmergencyStop({ config, ops, tasks, sse, bridge, runs: manager, restoreQueue() {} });
    const prompts: string[] = [];
    const usedModels: string[] = [];
    const secondFields = { ...fields, subject: 'Second fixture note' };
    const toolLists: string[][] = [];
    const model = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      const prompt = JSON.stringify(input.messages.at(-1));
      prompts.push(prompt);
      usedModels.push(input.model);
      toolLists.push((input.tools ?? []).map((definition: { function: { name: string } }) => definition.function.name));
      const resumed = prompt.includes('Pegas completed the approved external operation');
      const secondRequest = outcome === 'model and session changed' && prompts.length === 2;
      const finish = (resumed && !secondRequest) || outcome === 'read-only';
      const delta = finish ? { content: 'The browser permission check completed.' } : { tool_calls: [{ index: 0, id: 'fixture_call', type: 'function',
        function: { name: 'call_tool', arguments: JSON.stringify({ name: tool, arguments: secondRequest ? secondFields : fields }) } }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [{ delta: { role: 'assistant' }, finish_reason: null }, { delta, finish_reason: null },
        { delta: {}, finish_reason: finish ? 'stop' : 'tool_calls' }]) {
        res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });
    const { server } = createApiServer({ config, tx, projects, tasks, ops, sse, settings, executors, runManager: manager, emergencyStop });
    try {
      await bridge.start();
      for (const http of [server, model]) {
        http.listen(0, '127.0.0.1');
        await once(http, 'listening');
      }
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      settings.update({ protocol: 'openai-chat', baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
        apiKey: 'fixture', model: 'gpt-4o-mini', approvalPolicy: outcome === 'read-only' ? 'read_only' : 'ask' });
      const runId = 'run-browser-fixture';
      const now = new Date().toISOString();
      const task = TaskSchema.parse({ id: taskId, title: 'Submit test form', intent: 'Create one fixture note', projectId: null,
        executorId: 'pi', status: 'running', activeRunId: runId, workspaceMode: { kind: 'none' }, clarifiedGoal: null,
        mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now });
      tasks.insertTask(task);
      const waitForStatus = (status: string) => vi.waitFor(() => {
        const current = tasks.getTask(taskId);
        const run = current?.activeRunId ? tasks.getRun(current.activeRunId) : null;
        expect(current?.status, run?.errorMessage ?? run?.summary ?? undefined).toBe(status);
      }, { timeout: 10000 });
      await manager.startRun(task, runId);
      if (outcome === 'read-only') {
        await waitForStatus('completed');
        expect(toolLists[0]).not.toContain('call_tool');
        expect(getHeaders).toEqual([]);
        expect(sent).toEqual([]);
        return;
      }
      await waitForStatus('waiting_approval');
      expect(sent).toEqual([]);
      expect(profile.status()).toBe('idle');
      const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
      const { approvals: [approval] } = await (await fetch(`${base}/v1/approvals`, { headers })).json();
      expect(approval.decisionContext.rawDetail).toContain(form.page);
      expect(approval.decisionContext.rawDetail).toContain(form.action);
      expect(approval.decisionContext.rawDetail).toContain(form.accountLabel);
      expect(approval.decisionContext.rawDetail).toContain(fields.subject);
      expect(JSON.stringify(approval)).not.toMatch(/account-a-fixture|anti-forgery/);
      dropResponse = outcome === 'uncertain';
      holdResponse = outcome === 'emergency stop';
      if (outcome === 'revoked') settings.update({ approvalPolicy: 'read_only' });
      if (outcome === 'desktop reopened') {
        await profile.openDesktop();
        await profile.finishDesktop();
      }
      const approve = () => fetch(`${base}/v1/approvals/${encodeURIComponent(approval.id)}/resolve`, {
        method: 'POST', headers, body: JSON.stringify({ decision: 'approved', expectedPayloadDigest: approval.payloadDigest }),
      });
      const approvals = await Promise.all([approve(), approve()]);
      expect(approvals.map(response => response.status).sort()).toEqual([200, 409]);
      const { resumedRunId } = await approvals.find(response => response.ok)!.json();
      if (outcome === 'model and session changed') {
        const next = await vi.waitFor(async () => {
          const { approvals: [pending] } = await (await fetch(`${base}/v1/approvals`, { headers })).json();
          expect(pending?.runId).toBe(resumedRunId);
          return pending;
        }, { timeout: 10000 });
        expect(sent).toHaveLength(1);
        expect(next.decisionContext.rawDetail).toContain(secondFields.subject);
        expect(next.taintSource).toEqual({ serverId: 'pegas-browser-profile', tool: 'submit_note' });
        const sessions = join(piTaskDirectory(resolveExecutorStateDir(config.executorsDir, 'pi', null), taskId), 'sessions');
        expect((await readdir(sessions)).some(name => name.endsWith('.jsonl'))).toBe(true);
        await rm(sessions, { recursive: true });
        settings.update({ model: 'gpt-4.1-mini' });
        const second = await fetch(`${base}/v1/approvals/${encodeURIComponent(next.id)}/resolve`, {
          method: 'POST', headers, body: JSON.stringify({ decision: 'approved', expectedPayloadDigest: next.payloadDigest }),
        });
        expect(second.status).toBe(200);
        await waitForStatus('completed');
        await vi.waitFor(() => expect(manager.hasActiveHandle(taskId)).toBe(false));
        expect(sent.map(call => new URLSearchParams(call.body).get('subject'))).toEqual([fields.subject, secondFields.subject]);
        expect(usedModels).toEqual(['gpt-4o-mini', 'gpt-4o-mini', 'gpt-4.1-mini']);
        expect(ops.getKv(taskExternalTaintKey(taskId))).toEqual(next.taintSource);
        return;
      }
      if (outcome === 'emergency stop') {
        await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });
        emergencyStop.stop();
        await emergencyStop.whenIdle();
        expect(emergencyStop.status()).toMatchObject({ phase: 'stopped', message: expect.stringContaining('仍待核对') });
      }
      await waitForStatus(outcome === 'accepted' ? 'completed' : 'failed');
      await vi.waitFor(() => expect(manager.hasActiveHandle(taskId)).toBe(false));
      const pending = outcome === 'uncertain' || outcome === 'emergency stop';
      expect(sent).toHaveLength(outcome === 'desktop reopened' || outcome === 'revoked' ? 0 : 1);
      expect(ops.getKv(externalWriteTicketKey(resumedRunId))).toMatchObject({ state:
        outcome === 'accepted' ? 'applied' : pending ? 'unknown' : outcome === 'revoked' ? 'ready' : 'not_executed' });
      expect(ops.getKv(taskExternalTaintKey(taskId))).toEqual({ serverId: 'pegas-browser-profile', tool: 'submit_note' });
      expect(prompts).toHaveLength(outcome === 'accepted' ? 2 : 1);
      expect(JSON.stringify(prompts)).not.toMatch(/account-a-fixture|anti-forgery|Never relay application HTML/);
      const detail = await (await fetch(`${base}/v1/tasks/${taskId}`, { headers })).json();
      if (pending) expect(detail.externalWriteReview).toMatchObject({ runId: resumedRunId, destination: form.action, tool });
      else expect(detail.externalWriteReview).toBeUndefined();
      if (outcome === 'accepted') expect(detail.externalWriteReceipt).toMatchObject({ runId: resumedRunId, result: '目标服务已接受表单提交（HTTP 303）。', tool });
    } finally {
      await manager.cancelAllActive();
      await bridge.close();
      await mcp.close();
      await Promise.all([server, model].map(http => new Promise<void>(resolve => {
        http.close(() => resolve());
        http.closeAllConnections();
      })));
    }
  });
}, 35_000);

if (executablePath) {
  it('validates real Chromium native form bytes and refreshes only the declared anti-forgery field', async () => {
    await withProfile(async profile => {
      const proof = await profile.use('prepare', signal, (context, active) => preparePlaywrightForm(context, form, fields, active));
      expect(sent).toEqual([]);
      expect(JSON.stringify(proof)).not.toContain('account-a-fixture');
      expect(JSON.stringify(proof)).not.toContain('fixture-anti-forgery');
      html = originalHtml.replace('fixture-anti-forgery', 'fresh-server-value');
      const receipt: string[] = [];
      await profile.use('approved', signal, (context, active) => submitPlaywrightForm(context, form, fields, proof, active,
        () => claims.push('claim'), value => receipt.push(value)));
      expect(claims).toEqual(['claim']);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.headers.cookie).toContain('express:sess=account-a-fixture');
      expect(sent[0]!.headers.cookie).toContain('view=1');
      expect(Object.fromEntries(new URLSearchParams(sent[0]!.body))).toEqual({ ...fields, message: fields.message.replaceAll('\n', '\r\n'), _csrf: 'fresh-server-value' });
      expect(receipt).toEqual(['目标服务已接受表单提交（HTTP 303）。']);
      expect(getHeaders).toHaveLength(2);
      expect(getHeaders.every(cookie => cookie.includes('express:sess=account-a-fixture'))).toBe(true);
    });
  }, 25_000);

  it.each(['other account', 'changed account marker', 'changed target', 'changed form fields'])('refuses %s before sending', async (change) => {
    await withProfile(async profile => {
      const proof = await profile.use('prepare', signal, (context, active) => preparePlaywrightForm(context, form, fields, active));
      if (change === 'other account') await profile.use('switch-account', signal, context => context.addCookies([
        { name: 'express:sess', value: 'account-b-fixture', domain: 'forms.example.test', path: '/', secure: true, httpOnly: true,
          expires: Math.floor(Date.now() / 1000) + 3600 },
      ]));
      if (change === 'changed account marker') html = originalHtml.replace('fixture account A', 'fixture account B');
      if (change === 'changed target') html = originalHtml.replace('action="/create"', 'action="/other"');
      if (change === 'changed form fields') html = originalHtml.replace('maxlength="80"', 'maxlength="90"');
      await expect(profile.use('approved', signal, (context, active) => submitPlaywrightForm(context, form, fields, proof, active,
        () => claims.push('claim'), () => {}))).rejects.toThrow();
      expect(claims).toEqual([]);
      expect(sent).toEqual([]);
    });
  }, 25_000);
}
