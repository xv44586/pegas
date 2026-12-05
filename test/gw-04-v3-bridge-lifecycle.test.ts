import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { processGroupExists } from '../server/src/executor/process-group.js';
import { CuaDaemon } from '../server/src/mcp/cua-daemon.js';
import { ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { parseExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { ExternalMcpClient } from '../server/src/mcp/mcp-client.js';
import { PlaywrightRuntime } from '../server/src/mcp/playwright-runtime.js';
import { toolStartupMs, waitForToolOperation } from '../server/src/mcp/tool-operation.js';

const pi = process.env.PEGAS_TEST_REAL_PI;
const chromium = process.env.PEGAS_TEST_CHROMIUM;
const cuaApp = process.env.PEGAS_TEST_CUA_APP;

it.skipIf(!chromium || process.platform === 'win32')('starts real Chromium and its MCP bridge within five seconds of the first dispatch', async () => {
  const home = await mkdtemp('/tmp/pegas-crx-proof-');
  const runtime = new PlaywrightRuntime(home);
  vi.spyOn(runtime, 'executable').mockResolvedValue(chromium!);
  const mcp = new ExternalMcpManager(runtime);
  const page = 'https://pages.pegas.test/sample';
  const registry = parseExternalMcpRegistry(JSON.stringify({
    version: 3, playwright: { pages: [page] }, profiles: { general: { mcp: ['pegas-playwright'] } },
  }));
  try {
    const beforeCall = performance.now();
    let elapsed: number | undefined;
    let liveGroups: number[] = [];
    const beforeDispatch = vi.fn(() => {
      elapsed = performance.now() - beforeCall;
      liveGroups = mcp.processGroups().filter((group): group is number => Boolean(group && processGroupExists(group)));
      throw new Error('End the timing probe before sending any page request.');
    });
    const outcome = await mcp.call('browser-cold-start', registry.servers.get('pegas-playwright')!, 'read_page', { url: page },
      new AbortController().signal, () => {}, undefined, undefined, beforeDispatch);
    expect(outcome).toEqual({ ok: false, state: 'unavailable' });
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(elapsed).toBeLessThan(5000);
    expect(liveGroups).toHaveLength(2);
    expect(mcp.processGroups()).toEqual([]);
  } finally {
    await mcp.close();
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);

it.skipIf(!cuaApp || process.platform !== 'darwin')('starts the signed CuaDriver daemon and private MCP bridge within five seconds', async () => {
  const directory = await realpath(await mkdtemp('/tmp/pegas-cua-proof-'));
  const driver = new CuaDaemon(directory, await realpath(cuaApp!));
  let proxy: Awaited<ReturnType<CuaDaemon['start']>> | undefined;
  let daemonGroup: number | undefined;
  let proxyGroup: number | undefined;
  try {
    const beforeCall = performance.now();
    const startup = AbortSignal.timeout(toolStartupMs);
    proxy = await driver.start('com.apple.calculator', false, startup,
      group => { daemonGroup = group; }, group => { proxyGroup = group; });
    const client = new ExternalMcpClient({ name: 'Pegas lifecycle fixture', version: '1' });
    await waitForToolOperation(client.connect(proxy, { signal: startup, timeout: 1200 }), startup);
    expect(performance.now() - beforeCall).toBeLessThan(5000);
    expect(proxy.pgid).toBe(proxyGroup);
    expect(daemonGroup).toBeGreaterThan(1);
    expect(proxyGroup).toBeGreaterThan(1);
    expect(driver.pid).toBeGreaterThan(1);
  } finally {
    try {
      await Promise.all([driver.stop(), proxy?.close()]);
      if (daemonGroup) expect(processGroupExists(daemonGroup)).toBe(false);
      if (proxyGroup) expect(processGroupExists(proxyGroup)).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 12_000);

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server) {
  if (!server.listening) return;
  await new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function reply(res: ServerResponse, packet: { model: string }, tool?: { name: string; arguments: object }) {
  const delta = tool ? { tool_calls: [{ index: 0, id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function',
    function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] } : { content: 'Fixture review complete.' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const choice of [{ delta: { role: 'assistant' }, finish_reason: null }, { delta, finish_reason: null },
    { delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }]) {
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: packet.model, choices: [{ index: 0, ...choice }] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

function descendants(root: number) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n').flatMap(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3]! }] : [];
    });
  const owned = new Set([root]);
  for (let found = true; found;) {
    found = false;
    for (const row of rows) {
      if (owned.has(row.parent) && !owned.has(row.pid)) {
        owned.add(row.pid);
        found = true;
      }
    }
  }
  return rows.filter(row => row.pid !== root && owned.has(row.pid));
}

const mcpCall = (name: string) => ({ name: 'call_tool', arguments: { name } });

it.skipIf(!pi || process.platform === 'win32')('keeps the production Pi catalog lazy and recovers one external service in the same Run', async () => {
  const root = await mkdtemp('/tmp/pegas-bridge-proof-');
  const home = join(root, 'data');
  const repo = join(root, 'repo');
  const stdio = join(root, 'stdio-fixture.cjs');
  const launches = join(root, 'stdio-launches');
  const apiToken = randomUUID();
  const modelErrors: unknown[] = [];
  const requestCounts: Record<string, number> = {};
  const wait = <T,>(probe: () => T | Promise<T>) => vi.waitFor(probe, { timeout: 9000, interval: 80 });
  let child: ReturnType<typeof spawn> | undefined;
  let childExit: Promise<unknown[]> | undefined;
  let step = 0;
  let coldStart = 0;
  let firstGroup = 0;
  let serverLog = '';
  const stdioGroups = async () => (await readFile(launches, 'utf8')).trim().split('\n').filter(Boolean).map(Number);
  const assertIdle = async () => {
    const running = descendants(child!.pid!);
    expect(running.some(row => /(?:^|\/)pi(?:\s|\/|$)|--mode rpc/.test(row.command)), JSON.stringify(running)).toBe(true);
    expect(running.some(row => /chromium|chrome for testing|playwright-mcp-stdio|cua-driver|stdio-fixture\.cjs/i.test(row.command))).toBe(false);
    expect(await stdioGroups()).toEqual([]);
  };
  const gateway = createServer((req, res) => {
    void (async () => {
      const path = req.url!;
      requestCounts[path] = (requestCounts[path] ?? 0) + 1;
      if (path === '/unreachable') { res.destroy(); return; }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (path === '/healthy') {
        if (body.id === undefined) { res.writeHead(202).end(); return; }
        const result = body.method === 'initialize'
          ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : { content: [{ type: 'text', text: 'Healthy HTTP observation' }] };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
        return;
      }
      expect(path).toBe('/v1/chat/completions');
      const definitions: Array<{ function: { name: string; description: string } }> = body.tools;
      const tools = definitions.map(tool => tool.function.name);
      const find = definitions.find(tool => tool.function.name === 'find_tools')?.function.description;
      expect(find).toMatch(/dedicated.*Playwright.*CUA.*native/i);
      expect(tools).toEqual(expect.arrayContaining(['find_tools', 'call_tool', 'read_file', 'edit_file', 'list_dir']));
      expect(tools.length).toBeLessThanOrEqual(8);
      expect(tools.every((name: string) => !name.includes('__'))).toBe(true);
      const last = JSON.stringify(body.messages.at(-1));
      switch (++step) {
        case 1: await assertIdle(); return reply(res, body, { name: 'read_file', arguments: { path: 'fixture.txt' } });
        case 2: expect(last).toContain('Repository content'); await assertIdle(); return reply(res, body);
        case 3: await assertIdle(); return reply(res, body, { name: 'find_tools', arguments: { query: 'read' } });
        case 4:
          expect(last).toContain('pegas-playwright__read_page');
          expect(last).toContain('pegas-cua__observe_window');
          expect(last).toContain('local__read_info');
          expect(last.indexOf('local__read_info')).toBeLessThan(last.indexOf('pegas-playwright__read_page'));
          expect(last.indexOf('pegas-playwright__read_page')).toBeLessThan(last.indexOf('pegas-cua__observe_window'));
          await assertIdle();
          expect(requestCounts['/unreachable']).toBeUndefined();
          return reply(res, body, mcpCall('offline__read_info'));
        case 5:
          expect(last).toContain('External tool is unavailable.');
          expect(requestCounts['/unreachable']).toBeGreaterThan(0);
          coldStart = performance.now();
          return reply(res, body, mcpCall('local__read_info'));
        case 6:
          expect(last).toContain('STDIO fixture observation');
          expect(performance.now() - coldStart).toBeLessThan(5000);
          [firstGroup] = await stdioGroups();
          expect(processGroupExists(firstGroup)).toBe(true);
          await wait(() => expect(processGroupExists(firstGroup)).toBe(false));
          return reply(res, body, mcpCall('healthy__read_info'));
        case 7:
          expect(last).toContain('Healthy HTTP observation');
          return reply(res, body, mcpCall('local__read_info'));
        case 8:
          expect(last).toContain('STDIO fixture observation');
          expect(await stdioGroups()).toHaveLength(2);
          expect((await stdioGroups())[1]).not.toBe(firstGroup);
          return reply(res, body);
        default: throw new Error('Unexpected model request.');
      }
    })().catch(error => {
      modelErrors.push(error);
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    });
  });
  try {
    await Promise.all([mkdir(home), mkdir(repo), writeFile(launches, '')]);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args]);
    git('init', '-qb', 'main');
    await writeFile(join(repo, 'fixture.txt'), 'Repository content\n');
    git('add', '.');
    git('commit', '-qm', 'Fixture source');
    await writeFile(stdio, `
const { appendFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(launches)}, process.pid + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : { content: [{ type: 'text', text: 'STDIO fixture observation' }] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
`);
    const gatewayUrl = await listen(gateway);
    await writeFile(join(home, 'registry.yaml'), JSON.stringify({ version: 3, mcpServers: {
      local: { transport: 'stdio', command: process.execPath, args: [stdio], idleTimeoutSec: 1, readTools: ['read_info'] },
      offline: { transport: 'streamable_http', url: gatewayUrl + '/unreachable', readTools: ['read_info'] },
      healthy: { transport: 'streamable_http', url: gatewayUrl + '/healthy', readTools: ['read_info'] },
      catalog: { transport: 'stdio', command: process.execPath, args: [stdio], readTools: Array.from({ length: 18 }, (_, index) => `example_${index}`) },
    }, playwright: { pages: ['https://pages.pegas.test/sample'] }, cua: { apps: ['com.apple.calculator'] },
    profiles: { general: { mcp: ['pegas-cua', 'pegas-playwright', 'local', 'offline', 'healthy', 'catalog'] } } }), { mode: 0o600 });

    const reservation = createServer();
    const base = await listen(reservation);
    await close(reservation);
    const entry = resolve(process.env.PEGAS_TEST_SERVER_ENTRY ?? 'server/src/index.ts');
    child = spawn(process.execPath, ['--import', 'tsx', entry], {
      env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, PEGAS_HOME: home, PEGAS_API_TOKEN: apiToken,
        PEGAS_HOST: '127.0.0.1', PEGAS_PORT: new URL(base).port, PEGAS_V3_PI_BIN: pi,
        PEGAS_LLM_BASE_URL: gatewayUrl + '/v1', PEGAS_LLM_MODEL: 'gpt-4o-mini', PEGAS_LLM_API_KEY: 'fixture' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    childExit = once(child, 'close');
    for (const stream of [child.stdout, child.stderr]) stream!.on('data', chunk => { serverLog += String(chunk); });
    await wait(async () => {
      expect(child!.exitCode, serverLog).toBeNull();
      expect((await fetch(base + '/healthz', { signal: AbortSignal.timeout(1500) })).status).toBe(200);
    });
    expect(requestCounts['/unreachable']).toBeUndefined();
    expect(await stdioGroups()).toEqual([]);
    expect(await readdir(home)).not.toContain('mcp-hub-cards.json');

    const headers = { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' };
    for (const path of ['/mcp/hub/call', '/mcp/team']) {
      expect((await fetch(base + path, { method: 'POST' })).status).toBe(401);
      const retired = await fetch(base + path, { method: 'POST', headers });
      expect(retired.status).toBe(404);
      expect(await retired.json()).toEqual({ error: 'not_found', message: 'Endpoint not found.' });
    }
    const privateStatus = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({ socketPath: join(home, 'run-bridge.sock'), path: '/bridge/mcp/call-tool', method: 'POST' }, res => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
      });
      req.once('error', reject);
      req.end('{}');
    });
    expect(privateStatus).toBe(401);

    const post = (path: string, body: object) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const now = new Date().toISOString();
    expect((await post('/v1/projects', { id: 'bridge-fixture', name: 'BridgeFixture', defaultExecutor: 'pi', createdAt: now, updatedAt: now,
      workspacePaths: [{ alias: 'source', path: repo, isPrimary: true }] })).status).toBe(201);
    const run = async (text: string) => {
      const response = await post('/v1/messages', { mode: 'task', text: `@BridgeFixture ${text}` });
      expect(response.status).toBe(201);
      const { task } = await response.json();
      await wait(async () => {
        expect(modelErrors).toEqual([]);
        const detail = await (await fetch(base + '/v1/tasks/' + task.id, { headers })).json();
        expect(detail.task.status, JSON.stringify(detail.runs)).toBe('completed');
      });
    };
    await run('Inspect only the code fixture');
    expect(await stdioGroups()).toEqual([]);
    await run('Check the registered external tools');
    expect(step).toBe(8);
    const groups = await stdioGroups();
    await wait(() => expect(groups.every(group => !processGroupExists(group))).toBe(true));
    expect(modelErrors).toEqual([]);
  } finally {
    try {
      if (child && childExit && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const stopped = await Promise.race([childExit, delay(6000, null, { ref: false })]);
        if (!stopped) { child.kill('SIGKILL'); await childExit; }
        expect(stopped?.[0], serverLog).toBe(0);
      }
    } finally {
      await close(gateway);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 30_000);
