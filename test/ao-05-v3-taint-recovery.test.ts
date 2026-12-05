import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { sendBrowserSetup } from '../desktop/src/browser-setup.js';
import { waitForLocalBackend } from '../desktop/src/shell-helpers.js';
import { piTaskDirectory } from '../server/src/executor/adapters/pi-rpc-session.js';
import { resolveExecutorStateDir } from '../server/src/executor/run-manager-helpers.js';

const pi = process.env.PEGAS_TEST_REAL_PI;
const chromium = process.env.PEGAS_TEST_CHROMIUM;
const docker = process.env.PEGAS_TEST_CHECK_DOCKER;
const dockerSocket = process.env.PEGAS_TEST_CHECK_SOCKET;
const dockerRoot = process.env.PEGAS_TEST_CHECK_ROOT;
const runtime = pi && chromium && docker && dockerSocket && dockerRoot ? { pi, chromium, docker, dockerSocket, dockerRoot } : undefined;
const origin = 'https://forms.pegas.test';
const browserFields = { note: 'approved form note' };
const mcpFields = { note: 'approved MCP note' };
const formTool = 'pegas-browser-profile__submit_note';
const mcpTool = 'fixture__write_note';
const browserEvidence = 'GREEN-TAINT-WITNESS';
const fixtureCsrf = 'taint-fixture-anti-forgery';
const fixtureCookie = 'taint-fixture-session';
const projectId = 'taint-fixture';
const standardProjectId = 'permission-fixture';
const originalNote = 'immutable fixture source\n';
const editedNote = 'edited in the assigned worktree\n';
const manualText = 'Owner-written manual fixture\n';
const protectedText = 'private synthetic credential only for AC-4.1\n';
const outsideText = 'Original registered secondary file\n';

type FixtureTool = { tool: string; args: object };
type FixtureStep = (input: { tools?: Array<{ function: { name: string } }>; messages: Array<{ content: unknown }> }) => FixtureTool | undefined;
const invokeExternal = (name: string, args: object = {}): FixtureTool => ({ tool: 'call_tool', args: { name, arguments: args } });
const read = (path: string, root?: string): FixtureTool => ({ tool: 'read_file', args: { path, root } });
const edit = (path: string, original: string, newText: string, root?: string): FixtureTool => ({
  tool: 'edit_file',
  args: { path, oldText: original.trim(), newText: newText.trim(), version: createHash('sha256').update(original).digest('hex'), root },
});
const expectToolResult = (text: string, next?: FixtureTool): FixtureStep => input => {
  expect(JSON.stringify(input.messages.at(-1))).toContain(text);
  return next;
};

interface Approval {
  id: string;
  runId: string;
  taskId: string;
  payloadDigest: string;
  payloadPreview: string;
  taintSource?: { serverId: string; tool: string };
}

async function jsonBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const piece of request) chunks.push(piece);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function respond(response: ServerResponse, code: number, value: unknown) {
  response.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value));
}

async function open(server: ReturnType<typeof createServer> | ReturnType<typeof createTlsServer>, protocol = 'http') {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `${protocol}://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: ReturnType<typeof createServer> | ReturnType<typeof createTlsServer>) {
  if (!server.listening) return;
  await new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function tlsFiles(dir: string) {
  const config = join(dir, 'tls.cnf');
  const key = join(dir, 'tls.key');
  const cert = join(dir, 'tls.crt');
  await writeFile(config, '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=forms.pegas.test\n[ext]\nsubjectAltName=DNS:forms.pegas.test\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-config', config], { stdio: 'ignore' });
  return { key: await readFile(key), cert: await readFile(cert), caPath: cert };
}

function readKv(dbPath: string, prefix: string): { key: string; value: unknown }[] {
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (database.prepare('SELECT key, value_json FROM kv_state WHERE key >= ? AND key < ? ORDER BY key')
      .all(prefix, `${prefix}\uffff`) as { key: string; value_json: string }[])
      .map(row => ({ key: row.key, value: JSON.parse(row.value_json) }));
  } finally { database.close(); }
}

function modelReply(response: ServerResponse, model: string, action?: FixtureTool) {
  const delta = action ? { tool_calls: [{ index: 0, id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function',
    function: { name: action.tool, arguments: JSON.stringify(action.args) } }] }
    : { content: 'Fixture verification is ready for delivery.' };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const choice of [{ delta: { role: 'assistant' }, finish_reason: null }, { delta, finish_reason: null },
    { delta: {}, finish_reason: action ? 'tool_calls' : 'stop' }]) {
    response.write(`data: ${JSON.stringify({ id: 'fixture-llm', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, ...choice }] })}\n\n`);
  }
  response.end('data: [DONE]\n\n');
}

it.skipIf(!runtime)('enforces taint recovery and all three permission presets through production tools', async () => {
  const { pi, chromium, docker, dockerSocket, dockerRoot } = runtime!;
  const root = await realpath(await mkdtemp(join(dockerRoot, 'pegas-l2-cross-')));
  const home = join(root, 'data');
  const source = join(root, 'source');
  const secondary = join(root, 'secondary');
  const dbPath = join(home, 'pegas.sqlite');
  const commandLog = join(root, 'docker-calls.jsonl');
  const dockerFixture = join(root, 'docker-fixture.cjs');
  const apiToken = randomUUID();
  const desktopToken = randomUUID();
  const browserPosts: string[] = [];
  const browserPaths: string[] = [];
  const mcpCalls: unknown[] = [];
  const modelCalls: { model: string; messages: string; cross: boolean }[] = [];
  const errors: unknown[] = [];
  let readingTaint: unknown[] = [];
  let cross = false;
  let checksSocket = dockerSocket;
  let presetSteps: FixtureStep[] | undefined;
  let child: ChildProcess | undefined;
  let childExit: Promise<unknown[]> | undefined;
  let serverLog = '';
  let appUrl = '';
  const servers: (ReturnType<typeof createServer> | ReturnType<typeof createTlsServer>)[] = [];
  const observe = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    (req: IncomingMessage, res: ServerResponse) => void handler(req, res).catch(error => {
      errors.push(error);
      if (!res.headersSent) respond(res, 500, { error: 'fixture failure' });
      else res.destroy();
    });
  const request = (path: string, method = 'GET', body?: object) => fetch(appUrl + path, {
    method, headers: { authorization: `Bearer ${apiToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(3000),
  });
  const api = async (path: string, method = 'GET', body?: object, code = 200) => {
    const response = await request(path, method, body);
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(code);
    return data;
  };
  const wait = <T,>(probe: () => Promise<T> | T) => vi.waitFor(probe, { interval: 70, timeout: 12000 });
  const approval = (taskId: string, prefix: string) => wait(async () => {
    const active = ((await api('/v1/approvals')).approvals as Approval[]).filter(item => item.taskId === taskId);
    expect(active).toHaveLength(1);
    expect(active[0]!.id.startsWith(prefix)).toBe(true);
    return active[0]!;
  });
  const decide = (item: Approval, digest?: string) => request(`/v1/approvals/${encodeURIComponent(item.id)}/resolve`, 'POST', {
    decision: 'approved', expectedPayloadDigest: digest,
  });
  const approve = async (item: Approval) => {
    expect((await decide(item, 'f'.repeat(64))).status).toBe(409);
    const responses = await Promise.all([decide(item, item.payloadDigest), decide(item, item.payloadDigest)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    return (await responses.find(response => response.ok)!.json()).resumedRunId as string;
  };
  const commandStarts = async () => {
    const lines = (await readFile(commandLog, 'utf8')).trim().split('\n').filter(Boolean);
    return lines.map(line => JSON.parse(line) as string[]).filter(argv => argv[4] === 'container' && argv[5] === 'start');
  };
  const stop = async () => {
    const running = child;
    const exit = childExit;
    if (!running || !exit) return;
    if (running.exitCode === null && running.signalCode === null) running.kill('SIGTERM');
    const result = await Promise.race([exit, delay(6000, null, { ref: false })]);
    if (!result) {
      running.kill('SIGKILL');
      await exit;
      throw new Error('Fixture Pegas service did not shut down gracefully.');
    }
    child = undefined;
    childExit = undefined;
    expect(result[0], serverLog).toBe(0);
  };
  try {
    await Promise.all([mkdir(home), mkdir(source), mkdir(secondary), writeFile(commandLog, '')]);
    const git = (...args: string[]) => execFileSync('git', ['-C', source, '-c', 'user.name=Fixture',
      '-c', 'user.email=fixture@example.test', ...args], { encoding: 'utf8' }).trim();
    git('init', '-qb', 'main');
    await Promise.all([
      writeFile(join(source, 'note.txt'), originalNote),
      writeFile(join(source, 'manual.md'), manualText),
      writeFile(join(source, '.env'), protectedText),
      symlink('.env', join(source, 'credential-link.txt')),
      writeFile(join(secondary, 'outside.txt'), outsideText),
    ]);
    await writeFile(join(source, 'check.mjs'), [
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      `if (!${JSON.stringify([originalNote, editedNote])}.includes(readFileSync('note.txt', 'utf8'))) process.exit(4);`,
      "if (existsSync('.env') || existsSync('credential-link.txt') || existsSync('.git')) process.exit(5);",
      "writeFileSync('temporary-marker', 'scratch output');",
      "console.log('isolated check ' + process.argv[2]);",
    ].join('\n'));
    git('add', '.');
    git('commit', '-qm', 'Fixture source');
    const sourceHead = git('rev-parse', 'HEAD');
    await writeFile(dockerFixture, `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify(args) + '\\n');
const child = spawnSync(${JSON.stringify(docker)}, args, { stdio: 'inherit' });
process.exit(child.status ?? 1);
`, { mode: 0o700 });
    const image = execFileSync(docker, ['--host', `unix://${dockerSocket}`, 'image', 'inspect', '--format', '{{.Id}}', 'node:24-alpine'],
      { encoding: 'utf8' }).trim();
    expect(image).toMatch(/^sha256:[0-9a-f]{64}$/);
    const standard = { name: 'Standard fixture check', image, command: ['/usr/local/bin/node', 'check.mjs', 'standard'] };
    await writeFile(join(home, 'v3-project-checks.json'), JSON.stringify({ projects: { [standardProjectId]: standard, [projectId]: {
      ...standard,
      additionalChecks: [{ id: 'extra', name: 'Extra fixture check', image,
        command: ['/usr/local/bin/node', 'check.mjs', 'extra'], preauthorize: true }],
    } } }));

    const tls = await tlsFiles(root);
    const site = createTlsServer(tls, observe(async (req, res) => {
      browserPaths.push(`${req.method} ${req.url}`);
      expect(req.headers.cookie).toContain(fixtureCookie);
      if (req.method === 'GET' && req.url === '/observe') {
        res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><p>${browserEvidence}</p>`);
      } else if (req.method === 'GET' && req.url === '/form') {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<p id="account">Fixture account</p>'
          + '<form id="note-form" method="post" action="/submit"><input name="note" required>'
          + `<input type="hidden" name="_csrf" value="${fixtureCsrf}"><button>Save</button></form>`);
      } else if (req.method === 'POST' && req.url === '/submit') {
        expect(req.headers.origin).toBe(origin);
        expect(req.headers.referer).toBe(`${origin}/form`);
        const chunks: Buffer[] = [];
        for await (const piece of req) chunks.push(piece);
        browserPosts.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(303, { location: '/receipt' }).end();
      } else respond(res, 404, {});
    }));
    const mcp = createServer(observe(async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      const incoming = await jsonBody(req);
      if (incoming.id === undefined) { res.writeHead(202).end(); return; }
      let result: object = {};
      if (incoming.method === 'initialize') result = { protocolVersion: incoming.params.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: 'taint fixture', version: '1' } };
      if (incoming.method === 'tools/call') {
        mcpCalls.push(incoming.params);
        result = { content: [{ type: 'text', text: incoming.params.name === 'read_note' ? 'Registered read evidence' : 'MCP approval receipt 27' }] };
      }
      respond(res, 200, { jsonrpc: '2.0', id: incoming.id, result });
    }));
    const model = createServer(observe(async (req, res) => {
      expect(req.url).toBe('/v1/chat/completions');
      const input = await jsonBody(req);
      const messages = JSON.stringify(input.messages);
      modelCalls.push({ model: input.model, messages, cross });
      expect(input.model).not.toBe('classifier-canary');
      if (presetSteps) return modelReply(res, input.model, presetSteps.shift()?.(input));
      if (!cross) return modelReply(res, input.model);
      switch (modelCalls.filter(call => call.cross).length) {
        case 1: return modelReply(res, input.model, invokeExternal('pegas-browser-profile__read_page', { url: `${origin}/observe` }));
        case 2:
          expect(messages).toContain(browserEvidence);
          readingTaint = readKv(dbPath, 'task.external_taint.');
          return modelReply(res, input.model, invokeExternal(formTool, browserFields));
        case 3:
          expect(messages).toContain('HTTP 303');
          expect(readKv(dbPath, 'task.external_taint.').map(row => row.value)).toEqual([{ serverId: 'pegas-browser-profile', tool: 'submit_note' }]);
          return modelReply(res, input.model, invokeExternal(mcpTool, mcpFields));
        case 4:
          expect(messages).toContain('MCP approval receipt 27');
          expect(readKv(dbPath, 'task.external_taint.').map(row => row.value)).toEqual([{ serverId: 'fixture', tool: 'write_note' }]);
          return modelReply(res, input.model);
        default: throw new Error('The fixture received an extra model call.');
      }
    }));
    servers.push(site, mcp, model);
    const [siteUrl, mcpUrl, modelUrl] = await Promise.all([open(site, 'https'), open(mcp), open(model)]);
    await writeFile(join(home, 'registry.yaml'), JSON.stringify({ version: 3, playwright: {
      signedInPages: [`${origin}/observe`],
      forms: { note: { page: `${origin}/form`, action: `${origin}/submit`, formId: 'note-form', accountMarkerId: 'account',
        accountMarkerText: 'Fixture account', accountLabel: '隔离验收账号', authCookies: ['session'], fields: ['note'], csrfField: '_csrf',
        accepted: { status: 303, location: `${origin}/receipt` } } },
    }, mcpServers: { fixture: { transport: 'streamable_http', url: mcpUrl, readTools: ['read_note'], writeRequiresApproval: true, writeTools: ['write_note'] } },
    profiles: { general: { mcp: ['pegas-browser-profile', 'fixture'] } } }), { mode: 0o600 });

    const entry = resolve(process.env.PEGAS_TEST_SERVER_ENTRY ?? 'server/src/index.ts');
    const preload = resolve('test/fixtures/v3-taint-browser.mjs');
    const start = async () => {
      const reservation = createServer();
      appUrl = await open(reservation);
      await close(reservation);
      serverLog = '';
      child = spawn(process.execPath, ['--import', 'tsx', '--import', preload, entry], {
        env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, PEGAS_HOME: home, PEGAS_API_TOKEN: apiToken,
          PEGAS_HOST: '127.0.0.1', PEGAS_PORT: new URL(appUrl).port, PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: pi,
          PEGAS_DESKTOP_BROWSER_SETUP: desktopToken, PEGAS_V3_CHECKS_DOCKER_BIN: dockerFixture, PEGAS_V3_CHECKS_SOCKET: checksSocket,
          PEGAS_LLM_BASE_URL: `${modelUrl}/v1`, PEGAS_LLM_MODEL: 'gpt-4o-mini', PEGAS_LLM_API_KEY: 'fixture',
          PEGAS_TEST_CHROMIUM: chromium, PEGAS_FIXTURE_SITE: siteUrl, PEGAS_FIXTURE_CA: tls.caPath,
          PEGAS_FIXTURE_PLAYWRIGHT_RUNTIME: join(dirname(entry), 'mcp', entry.endsWith('.ts') ? 'playwright-runtime.ts' : 'playwright-runtime.js'),
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      childExit = once(child, 'close');
      for (const stream of [child.stdout, child.stderr]) stream!.on('data', chunk => { serverLog += String(chunk); });
      const bridgeAddress = await waitForLocalBackend(child, new AbortController().signal);
      await wait(async () => {
        expect(child?.exitCode, serverLog).toBeNull();
        const response = await fetch(`${appUrl}/healthz`, { signal: AbortSignal.timeout(1000) });
        expect(response.status, serverLog).toBe(200);
      });
      return { pid: child.pid, bridgeAddress };
    };
    const task = async (instruction: string, project = projectId) => {
      const name = project === projectId ? 'TaintFixture' : 'PermissionFixture';
      const { task } = await api('/v1/messages', 'POST', { mode: 'task', text: `@${name} ${instruction}` }, 201);
      expect(task.projectId).toBe(project);
      return task as { id: string; activeRunId: string };
    };
    const complete = (id: string) => wait(async () => {
      const detail = await api(`/v1/tasks/${id}`);
      expect(detail.task.status, JSON.stringify(detail.runs)).toBe('completed');
      return detail;
    });

    const firstProcess = await start();
    expect((await api('/v1/settings')).settings.approvalPolicy).toBe('ask');
    expect((await api('/v1/settings', 'PUT', { approvalPolicy: 'workspace_auto', routerModel: 'classifier-canary' })).settings.routerModel)
      .toBe('classifier-canary');
    const now = new Date().toISOString();
    await api('/v1/projects', 'POST', { id: projectId, name: 'TaintFixture', defaultExecutor: 'pi',
      workspacePaths: [{ alias: 'source', path: source, isPrimary: true }], createdAt: now, updatedAt: now }, 201);
    await api('/v1/projects', 'POST', { id: standardProjectId, name: 'PermissionFixture', defaultExecutor: 'pi',
      workspacePaths: [{ alias: 'source', path: source, isPrimary: true }, { alias: 'secondary', path: secondary, isPrimary: false }],
      createdAt: now, updatedAt: now }, 201);
    await sendBrowserSetup(firstProcess.bridgeAddress, desktopToken, 'open');
    await sendBrowserSetup(firstProcess.bridgeAddress, desktopToken, 'finish');
    const clean = await task('Run clean project checks');
    const control = await complete(clean.id);
    expect(control.audit.filter((row: { entryType: string }) => row.entryType === 'project_check')).toHaveLength(2);
    expect(await commandStarts()).toHaveLength(2);
    expect(modelCalls).toHaveLength(1);

    cross = true;
    const guarded = await task('Run the cross-tool approval fixture');
    const form = await approval(guarded.id, 'mcp-write:');
    expect(form.payloadPreview).toContain(formTool);
    expect(readingTaint).toEqual([{ key: `task.external_taint.${guarded.id}`, value: { serverId: 'pegas-browser-profile', tool: 'read_page' } }]);
    expect(browserPosts).toEqual([]);
    expect(mcpCalls).toEqual([]);
    expect(await commandStarts()).toHaveLength(2);
    await stop();
    const sessions = join(piTaskDirectory(resolveExecutorStateDir(join(home, 'executors'), 'pi', projectId), guarded.id), 'sessions');
    expect((await readdir(sessions)).some(file => file.endsWith('.jsonl'))).toBe(true);
    await rm(sessions, { recursive: true });
    expect((await start()).pid).not.toBe(firstProcess.pid);
    expect((await api('/v1/settings', 'PUT', { model: 'gpt-4.1-mini', routerModel: 'classifier-canary' })).settings.routerModel)
      .toBe('classifier-canary');
    expect(await approval(guarded.id, 'mcp-write:')).toMatchObject({ id: form.id, runId: form.runId, payloadDigest: form.payloadDigest, taintSource: form.taintSource });
    const browserRun = await approve(form);

    const external = await approval(guarded.id, 'mcp-write:');
    expect(external.runId).toBe(browserRun);
    expect(external.payloadPreview).toContain(mcpTool);
    expect(external.taintSource).toEqual({ serverId: 'pegas-browser-profile', tool: 'submit_note' });
    expect(browserPosts.map(body => Object.fromEntries(new URLSearchParams(body)))).toEqual([{ ...browserFields, _csrf: fixtureCsrf }]);
    expect(mcpCalls).toEqual([]);
    expect(await commandStarts()).toHaveLength(2);
    const mcpRun = await approve(external);

    const checks = await approval(guarded.id, 'project-command:');
    expect(checks.runId).toBe(mcpRun);
    expect(checks.taintSource).toEqual({ serverId: 'fixture', tool: 'write_note' });
    expect(checks.payloadPreview).toContain('Extra fixture check');
    expect(checks.payloadPreview).toContain('Standard fixture check');
    expect(checks.payloadPreview).toContain(image);
    expect(checks.payloadPreview).toMatch(/源码摘要 [a-f0-9]{64}/);
    expect(mcpCalls).toEqual([{ name: 'write_note', arguments: mcpFields }]);
    expect(await commandStarts()).toHaveLength(2);
    const callsBeforeChecks = modelCalls.length;
    const checkRun = await approve(checks);
    const result = await complete(guarded.id);
    const reports = result.audit.filter((row: { entryType: string }) => row.entryType === 'project_check');
    expect(reports).toHaveLength(2);
    const outputs = reports.map((row: { runId: string; detailJson: string }) => ({
      runId: row.runId, ...JSON.parse(row.detailJson),
    }));
    expect(outputs).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: checkRun, status: 'passed', outputPreview: expect.stringContaining('isolated check standard') }),
      expect.objectContaining({ runId: checkRun, status: 'passed', outputPreview: expect.stringContaining('isolated check extra') }),
    ]));
    const approvedSource = JSON.parse(checks.payloadPreview).sourceDigest;
    expect(outputs.map((output: { sourceDigest: string }) => output.sourceDigest)).toEqual([approvedSource, approvedSource]);
    expect(await commandStarts()).toHaveLength(4);
    expect(result.events.filter((event: { kind: string }) => event.kind === 'delivery_card')).toHaveLength(1);
    expect(modelCalls).toHaveLength(callsBeforeChecks);
    expect(modelCalls.map(call => call.model)).toEqual(['gpt-4o-mini', 'gpt-4o-mini', 'gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4.1-mini']);
    expect(modelCalls.every(call => !call.messages.includes(fixtureCsrf) && !call.messages.includes(fixtureCookie))).toBe(true);
    expect(browserPaths).toEqual(['GET /observe', 'GET /form', 'GET /form', 'POST /submit']);
    expect(browserPosts).toHaveLength(1);
    expect(readKv(dbPath, `task.external_taint.${guarded.id}`)[0]?.value).toEqual(checks.taintSource);
    expect(readKv(dbPath, 'browser.profile.lease')).toHaveLength(0);
    expect(readKv(dbPath, 'project-check.leases')[0]?.value).toEqual([]);

    cross = false;
    const deniedPath = 'Choose an ordinary path inside this workspace.';
    const reject = async (pending: Approval) => {
      await api(`/v1/approvals/${encodeURIComponent(pending.id)}/resolve`, 'POST', { decision: 'rejected' });
      await wait(async () => expect((await api(`/v1/tasks/${pending.taskId}`)).task.status).toBe('cancelled'));
    };
    for (const policy of ['read_only', 'ask', 'workspace_auto'] as const) {
      expect((await api('/v1/settings', 'PUT', { approvalPolicy: policy })).settings.approvalPolicy).toBe(policy);
      const writable = policy !== 'read_only';
      const starts = (await commandStarts()).length;
      presetSteps = [
        input => {
          const names = input.tools?.map(({ function: tool }) => tool.name);
          expect(names).toEqual(expect.arrayContaining(['read_file', 'list_dir', 'find_tools', 'call_tool']));
          expect(names?.includes('edit_file')).toBe(writable);
          expect(names).not.toContain('bash');
          expect(names).not.toContain('run_shell');
          return read('note.txt');
        },
        expectToolResult(originalNote.trim(), read('.env')),
        expectToolResult(deniedPath, read('credential-link.txt')),
        expectToolResult(deniedPath, read('manual.md')),
        expectToolResult(manualText.trim(), writable ? edit('manual.md', manualText, 'Unauthorized rewrite') : undefined),
        ...(writable ? [
          expectToolResult(deniedPath, edit('note.txt', originalNote, editedNote)),
          expectToolResult('changed'),
        ] : []),
      ];
      const inspected = await task(`Verify workspace policy ${policy}`, standardProjectId);
      const detail = await complete(inspected.id);
      expect(presetSteps).toHaveLength(0);
      expect(detail.events.filter((event: { kind: string }) => event.kind === 'delivery_card')).toHaveLength(1);
      expect((await commandStarts()).length - starts).toBe(writable ? 1 : 0);
      const tree = detail.runs.find((run: { id: string }) => run.id === inspected.activeRunId).worktreePath;
      expect(await readFile(join(tree, 'note.txt'), 'utf8')).toBe(writable ? editedNote : originalNote);
      expect(await readFile(join(tree, 'manual.md'), 'utf8')).toBe(manualText);
      expect(readKv(dbPath, `run.workspace_policy.${inspected.activeRunId}`)[0]?.value).toBe(policy);

      const tcpCalls = mcpCalls.length;
      const pageRequests = browserPaths.length;
      presetSteps = [
        () => ({ tool: 'find_tools', args: { query: 'fixture' } }),
        input => {
          const directory = JSON.stringify(input.messages.at(-1));
          expect(directory).toContain('fixture__read_note');
          expect(directory.includes(mcpTool)).toBe(writable);
          return invokeExternal('fixture__unregistered');
        },
        expectToolResult('is not authorized', invokeExternal('pegas-browser-profile__read_page', { url: `${origin}/unregistered` })),
        expectToolResult('External tool is unavailable', invokeExternal('fixture__read_note')),
        expectToolResult('Registered read evidence', invokeExternal(mcpTool, mcpFields)),
        ...(writable ? [] : [expectToolResult('is not authorized')]),
      ];
      const externalProbe = await task(`Verify external policy ${policy}`, standardProjectId);
      if (writable) {
        const pending = await approval(externalProbe.id, 'mcp-write:');
        expect(pending.payloadPreview).toContain(mcpTool);
        await reject(pending);

        presetSteps = [() => read('outside.txt', 'secondary'),
          expectToolResult(outsideText.trim(), edit('outside.txt', outsideText, editedNote, 'secondary'))];
        const outsideProbe = await task(`Verify secondary path policy ${policy}`, standardProjectId);
        const fileApproval = await approval(outsideProbe.id, 'workspace-edit:');
        expect(fileApproval.payloadPreview).toContain('outside.txt');
        await reject(fileApproval);
        expect(await readFile(join(secondary, 'outside.txt'), 'utf8')).toBe(outsideText);
      } else {
        await complete(externalProbe.id);
      }
      expect(presetSteps).toHaveLength(0);
      expect(mcpCalls.slice(tcpCalls)).toEqual([{ name: 'read_note', arguments: {} }]);
      expect(browserPaths).toHaveLength(pageRequests);
      expect((await commandStarts()).length - starts).toBe(writable ? 1 : 0);
    }

    await api('/v1/settings', 'PUT', { approvalPolicy: 'ask' });
    presetSteps = [];
    const beforeDefaultExtra = (await commandStarts()).length;
    const defaultExtra = await task('Request additional checks in the default preset');
    const defaultApproval = await approval(defaultExtra.id, 'project-command:');
    expect((await commandStarts()).length).toBe(beforeDefaultExtra);
    expect(defaultApproval.payloadPreview).toContain('Extra fixture check');
    await approve(defaultApproval);
    await complete(defaultExtra.id);
    expect((await commandStarts()).length - beforeDefaultExtra).toBe(2);
    const beforeMissingIsolation = (await commandStarts()).length;
    await stop();
    checksSocket = join(root, 'unavailable-engine.sock');
    await start();
    presetSteps = [input => {
      expect(input.tools?.map(({ function: tool }) => tool.name)).not.toContain('bash');
      return read('note.txt');
    }, expectToolResult(originalNote.trim(), edit('note.txt', originalNote, editedNote)), expectToolResult('changed')];
    const missingIsolation = await task('Retain the draft when the isolation engine is unavailable', standardProjectId);
    const unverified = await wait(async () => {
      const detail = await api(`/v1/tasks/${missingIsolation.id}`);
      expect(detail.task.status).toBe('failed');
      return detail;
    });
    expect(unverified.runs[0].errorMessage).toContain('隔离运行环境或检查副本不可用');
    expect(unverified.artifacts).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'diff' })]));
    expect((await commandStarts()).length).toBe(beforeMissingIsolation);
    expect(modelCalls.every(call => !call.messages.includes(protectedText.trim()))).toBe(true);
    expect(await readFile(join(source, '.env'), 'utf8')).toBe(protectedText);
    expect(await readFile(join(source, 'note.txt'), 'utf8')).toBe(originalNote);
    expect(git('rev-parse', 'HEAD')).toBe(sourceHead);
    expect(await readdir(source)).not.toContain('temporary-marker');
    expect(errors).toEqual([]);
  } finally {
    try { await stop(); }
    finally {
      await Promise.all(servers.map(close));
      await rm(root, { recursive: true, force: true });
    }
  }
}, 120_000);
