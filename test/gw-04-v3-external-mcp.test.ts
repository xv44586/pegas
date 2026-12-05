import { createServer, request, type Server } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { loadExternalMcpRegistry, parseExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { ExternalMcpRun, taskExternalTaintKey } from '../server/src/mcp/external-mcp-run.js';

import { TaskSchema } from '../packages/contracts/src/index.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { ManagedMcpStdio } from '../server/src/mcp/managed-stdio.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { processGroupExists } from '../server/src/executor/process-group.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const roots: string[] = [];
const managers: ExternalMcpManager[] = [];
const servers: Server[] = [];
const signal = new AbortController().signal;
const live = () => undefined;

afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.close()));
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root() {
  const path = mkdtempSync(join(tmpdir(), 'pegas-external-mcp-'));
  roots.push(path);
  return path;
}

function manager() {
  const instance = new ExternalMcpManager();
  managers.push(instance);
  return instance;
}

function registryText(mcpServers: object, mcp: string[]) {
  return JSON.stringify({ version: 3, mcpServers, profiles: { general: { mcp } } });
}

function stdioFixture(home: string, delayInitialize = 0, exitFirstLaunchAfterCall = false, delayReconnect = delayInitialize) {
  const script = join(home, 'mcp.fixture.cjs');
  const launches = join(home, 'launches');
  const actions = join(home, 'actions');
  const environment = join(home, 'environment');
  writeFileSync(script, `
const fs = require('node:fs');
const rl = require('node:readline');
fs.writeFileSync(${JSON.stringify(environment)}, JSON.stringify({ home:process.env.HOME, cwd:process.cwd() }));
const isFirstLaunch = !fs.existsSync(${JSON.stringify(launches)});
fs.appendFileSync(${JSON.stringify(launches)}, process.pid + '\\n');
rl.createInterface({input: process.stdin}).on('line', (line) => {
  const {id,method,params} = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: {tools:{}}, serverInfo:{name:'fixture',version:'1.0'} };
  if (method === 'tools/list') result = { tools:[{name:'read_info',inputSchema:{type:'object'}}] };
  if (method === 'tools/call') {
    fs.appendFileSync(${JSON.stringify(actions)}, params.name + '\\n');
    result = {content:[{type:'text',text:'Fixture observation'}]};
  }
  const reply = () => console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
  if(method === 'initialize')setTimeout(reply, isFirstLaunch ? ${delayInitialize} : ${delayReconnect});
  else reply();
  if (method === 'tools/call' && isFirstLaunch && ${exitFirstLaunchAfterCall}) setTimeout(() => process.exit(0), 30);
});
`);
  return { config: { transport: 'stdio', command: process.execPath, args: [script], idleTimeoutSec: 1, readTools: ['read_info'], writeTools: ['write_outside'] }, launches, actions, environment };
}

async function bind(server: Server) {
  servers.push(server);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback fixture did not bind.');
  return `http://127.0.0.1:${address.port}`;
}

describe('GW-04 external MCP', () => {
  it('orders matching dedicated tools, browser tools and native tools before the directory limit', async () => {
    const home = root();
    const fixture = stdioFixture(home);
    const registry = parseExternalMcpRegistry(JSON.stringify({
      version: 3,
      mcpServers: { earlier: { ...fixture.config, readTools: Array.from({ length: 10 }, (_, index) => `lookup_${index}`) },
        later: { ...fixture.config, readTools: ['lookup'] } },
      playwright: { pages: ['https://pages.pegas.test/sample'], signedInPages: ['https://pages.pegas.test/account'] },
      cua: { apps: ['com.apple.calculator'] },
      profiles: { general: { mcp: ['pegas-cua', 'pegas-browser-profile', 'earlier', 'pegas-playwright', 'later'] } },
    }));
    const scope = new ExternalMcpRun(manager(), registry, {
      runId: 'directory', profile: 'general', reserve: live, assertRunning: live, markTainted: vi.fn(),
    });
    const find = (callId: string, query: string) => scope.run({ callId, tool: 'find_tools', args: { query } }, live, signal);
    await expect(find('all', '')).resolves.toMatchObject({ ok: true, data: [
      ...Array.from({ length: 10 }, (_, index) => ({ name: `earlier__lookup_${index}` })),
      { name: 'later__lookup' }, { name: 'pegas-browser-profile__read_page' },
    ] });
    await expect(find('browser', 'read_page')).resolves.toMatchObject({ ok: true, data: [
      { name: 'pegas-browser-profile__read_page' }, { name: 'pegas-playwright__read_page' },
    ] });
    await expect(find('native', 'observe_window')).resolves.toMatchObject({ ok: true, data: [{ name: 'pegas-cua__observe_window' }] });
    expect(existsSync(fixture.launches)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.env.PEGAS_TEST_MCP_DEFAULT_IDLE !== '1')(
    'reaps a real stdio group after the default ten minutes of inactivity', async () => {
      const fixture = stdioFixture(root());
      const registry = parseExternalMcpRegistry(registryText({
        fixture: { ...fixture.config, idleTimeoutSec: undefined },
      }, ['fixture']));
      expect(registry.servers.get('fixture')?.config.idleTimeoutSec).toBe(600);
      const mcp = manager();
      const runId = 'default-idle';
      const scope = new ExternalMcpRun(mcp, registry, { runId, profile: 'general', assertRunning: live, reserve: live, markTainted: live });
      await expect(scope.run({ callId: 'discover', tool: 'find_tools', args: { query: '' } }, live, signal))
        .resolves.toMatchObject({ ok: true });
      expect(existsSync(fixture.launches)).toBe(false);
      const startedAt = performance.now();
      await expect(scope.run({ callId: 'read', tool: 'call_tool', args: { name: 'fixture__read_info' } }, live, signal))
        .resolves.toMatchObject({ ok: true });
      expect(performance.now() - startedAt).toBeLessThan(5_000);
      const idleAt = performance.now();
      const pid = Number(readFileSync(fixture.launches, 'utf8').trim());
      expect(processGroupExists(pid)).toBe(true);
      await delay(590_000);
      expect(processGroupExists(pid)).toBe(true);
      await vi.waitFor(() => {
        expect(processGroupExists(pid)).toBe(false);
        expect(mcp.hasRun(runId)).toBe(false);
      }, { interval: 250, timeout: 20_000 });
      expect(performance.now() - idleAt).toBeGreaterThanOrEqual(599_000);
      expect(readFileSync(fixture.actions, 'utf8')).toBe('read_info\n');
    }, 620_000,
  );

  it('retires Calculator controls on a permission change and authorized windows on registry withdrawal', async () => {
    const registry = (blockedBundleIds: string[] = []) => parseExternalMcpRegistry(JSON.stringify({
      version: 3, cua: { apps: ['com.apple.calculator'], calculatorButtons: true, blockedBundleIds },
      profiles: { general: { mcp: ['pegas-cua'] } },
    }));
    const first = registry();
    let current = first;
    let mayControlCua = true;
    const mcp = manager();
    const callCua = vi.spyOn(mcp, 'call').mockResolvedValue({ ok: true, content: 'Calculator observation' });
    const session = new ExternalMcpRun(mcp, first, { runId: 'cua-registry', profile: 'general', assertRunning: live,
      reserve: live, markTainted: live, mayControlCua: () => mayControlCua }, () => current);
    const invoke = (callId: string, tool: string) => session.run({ callId, tool: 'call_tool',
      args: { name: `pegas-cua__${tool}`, arguments: { bundleId: 'com.apple.calculator' } } }, live, signal);
    await expect(invoke('press', 'press_calculator_button')).resolves.toMatchObject({ ok: true });
    mayControlCua = false;
    await expect(invoke('press', 'press_calculator_button')).resolves.toMatchObject({ ok: false });
    await expect(invoke('observe', 'observe_window')).resolves.toMatchObject({ ok: true });
    current = registry(['com.apple.calculator']);
    await expect(invoke('observe-again', 'observe_window')).resolves.toMatchObject({ ok: false });
    expect(callCua).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('returns only explicitly read-only tools without spawning (writeRequiresApproval=%s)', async (writeRequiresApproval) => {
    const home = root();
    const fixture = stdioFixture(home);
    const config = { ...fixture.config, writeRequiresApproval, readTools: ['read_info', 'ambiguous'], writeTools: ['write_outside', 'ambiguous'] };
    const yaml = registryText({ fixture: config, broken: { transport: 'stdio', command: 'sh' } }, ['fixture', 'broken']);
    writeFileSync(join(home,'registry.yaml'), yaml, {mode:0o600});
    const registry = loadExternalMcpRegistry(home);
    expect([...registry.servers.keys()]).toEqual(['fixture']);
    expect(parseExternalMcpRegistry(yaml.replace('"version":3','"version":1')).servers.size).toBe(0);
    const scope = { runId:'test-run', profile:'general', assertRunning:live, reserve:vi.fn(), markTainted:vi.fn() };
    const session = new ExternalMcpRun(manager(), registry, scope);
    const find = await session.run({ callId:'find', tool:'find_tools', args:{query:''} }, live, signal);
    expect(find).toMatchObject({ ok:true, data:[{name:'fixture__read_info'}] });
    expect(existsSync(fixture.launches)).toBe(false);
    const write = await session.run({ callId:'write', tool:'call_tool', args:{name:'fixture__write_outside'} }, live, signal);
    expect(write.ok).toBe(false);
    const ambiguous = await session.run({ callId:'ambiguous', tool:'call_tool', args:{name:'fixture__ambiguous'} }, live, signal);
    expect(ambiguous.ok).toBe(false);
    expect(existsSync(fixture.launches)).toBe(false);

    const call = { callId:'call', tool:'call_tool', args:{name:'fixture__read_info'} };
    const result = await session.run(call,live,signal);
    expect(result).toMatchObject({ ok:true, data:{text:'Fixture observation'} });
    expect((await session.run(call,live,signal))).toEqual(result);
    expect(readFileSync(fixture.actions,'utf8')).toBe('read_info\n');
    const isolated = JSON.parse(readFileSync(fixture.environment, 'utf8'));
    expect(realpathSync(isolated.cwd)).toBe(realpathSync(isolated.home));
    expect(realpathSync(isolated.home)).not.toBe(realpathSync(home));
    expect(scope.markTainted).toHaveBeenCalledTimes(1);
    expect(scope.reserve).toHaveBeenCalledTimes(4);
    await expect(session.run({ ...call, args:{name:'fixture__other'} },live,signal)).rejects.toMatchObject({statusCode:409});
    const child = Number(readFileSync(fixture.launches,'utf8').trim());
    expect(child).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(child,0)).toThrow(), { timeout: 3500 });
  });

  it.each(['reconnect', 'disconnect', 'revoke', 'close Run', 'pause dispatch', 'unconfirmed cleanup', 'startup deadline', 'shared startup deadline', 'shared startup disconnect', 'shared startup revoke'] as const)(
    'handles a new stdio read while the previous connection is retiring (%s)', async scenario => {
      const sharedStartup = scenario.startsWith('shared startup');
      const fixture = stdioFixture(root(), 0, true, sharedStartup ? 1_700 : 0);
      const config = { ...fixture.config, idleTimeoutSec: 600, readTools: ['read_info', 'read_other'] };
      const registry = parseExternalMcpRegistry(registryText({ fixture: config }, ['fixture']));
      let currentRegistry = registry;
      const scope = { runId: 'reconnect', profile: 'general', assertRunning: live, reserve: vi.fn(), markTainted: vi.fn() };
      const mcp = manager();
      const session = new ExternalMcpRun(mcp, registry, scope, () => currentRegistry);
      const disconnected = new AbortController();
      const call = (callId: string, connection = signal, tool = 'read_info') =>
        session.run({ callId, tool: 'call_tool', args: { name: `fixture__${tool}` } }, live, connection);
      const childStopped = Promise.withResolvers<void>();
      const finishCleanup = Promise.withResolvers<void>();
      const originalClose = ManagedMcpStdio.prototype.close;
      let previous: ManagedMcpStdio | undefined;
      const close = vi.spyOn(ManagedMcpStdio.prototype, 'close').mockImplementation(function (this: ManagedMcpStdio) {
        previous ??= this;
        const closing = originalClose.call(this);
        return this === previous ? closing.then(() => {
          childStopped.resolve();
          return finishCleanup.promise;
        }) : closing;
      });
      try {
        const first = await call('first');
        expect(first).toMatchObject({ ok: true });
        await childStopped.promise;
        const launches = () => readFileSync(fixture.launches, 'utf8').trim().split('\n').map(Number);
        expect(processGroupExists(launches()[0]!)).toBe(false);
        expect(mcp.hasRun(scope.runId)).toBe(true);
        const settled = vi.fn();
        const clientSignal = scenario === 'startup deadline' ? AbortSignal.timeout(6_000) : disconnected.signal;
        const second = call('second', clientSignal);
        void second.then(settled, settled);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();
        expect(launches()).toHaveLength(1);
        expect(await call('first')).toEqual(first);

        if (scenario === 'reconnect') {
          const replay = call('second');
          const third = call('third');
          finishCleanup.resolve();
          await expect(second).resolves.toMatchObject({ ok: true });
          expect(await replay).toEqual(await second);
          await expect(third).resolves.toMatchObject({ ok: true });
          expect(readFileSync(fixture.actions, 'utf8')).toBe('read_info\nread_info\nread_info\n');
          expect(launches()).toHaveLength(2);
          expect(scope.markTainted).toHaveBeenCalledTimes(3);
          return;
        }

        if (sharedStartup) {
          if (scenario === 'shared startup deadline') await delay(3_500);
          const fresh = Promise.withResolvers<Awaited<ReturnType<typeof call>>>();
          let checks = 0;
          const revokeOnlyEarlier = scenario === 'shared startup revoke';
          const freshTool = revokeOnlyEarlier ? 'read_other' : 'read_info';
          const admitFresh = () => {
            if (!mcp.hasRun(scope.runId)) fresh.resolve(call('fresh', signal, freshTool));
            else if (++checks < 1000) queueMicrotask(admitFresh);
            else fresh.reject(new Error('The previous connection did not release its map entry.'));
          };
          finishCleanup.resolve();
          queueMicrotask(admitFresh);
          if (scenario === 'shared startup disconnect') {
            await vi.waitFor(() => expect(launches()).toHaveLength(2));
            disconnected.abort();
          }
          if (revokeOnlyEarlier) {
            await vi.waitFor(() => expect(launches()).toHaveLength(2));
            currentRegistry = parseExternalMcpRegistry(registryText({ fixture: { ...config, readTools: ['read_other'] } }, ['fixture']));
          }
          const [earlier, successor] = await Promise.all([second, fresh.promise]);
          expect(earlier).toMatchObject({ ok: false, message: expect.stringContaining(revokeOnlyEarlier ? '权限' : 'unavailable') });
          expect(successor).toMatchObject({ ok: true });
          expect(launches()).toHaveLength(2);
          expect(readFileSync(fixture.actions, 'utf8')).toBe(`read_info\n${freshTool}\n`);
          expect(scope.markTainted).toHaveBeenCalledTimes(2);
          return;
        }

        if (scenario === 'disconnect') {
          disconnected.abort();
          await expect(second).resolves.toMatchObject({ ok: false });
          expect(mcp.hasRun(scope.runId)).toBe(true);
        }
        if (scenario === 'revoke') currentRegistry = parseExternalMcpRegistry('{}');
        if (scenario === 'close Run') {
          session.close();
          await expect(second).rejects.toMatchObject({ statusCode: 409 });
        }
        if (scenario === 'pause dispatch') mcp.pauseForEmergencyStop();
        if (scenario === 'startup deadline') {
          await expect(second).resolves.toMatchObject({ ok: false, message: expect.stringContaining('unavailable') });
          expect(clientSignal.aborted).toBe(false);
          expect(mcp.hasRun(scope.runId)).toBe(true);
        }
        if (scenario === 'unconfirmed cleanup') finishCleanup.reject(new Error('Cleanup remains unconfirmed'));
        else finishCleanup.resolve();

        if (scenario === 'close Run') await expect(second).rejects.toMatchObject({ statusCode: 409 });
        else await expect(second).resolves.toMatchObject({ ok: false });
        expect(readFileSync(fixture.actions, 'utf8')).toBe('read_info\n');
        expect(launches()).toHaveLength(1);
        expect(scope.markTainted).toHaveBeenCalledOnce();

        if (scenario === 'unconfirmed cleanup') {
          await expect(second).resolves.toMatchObject({ ok: false, message: expect.stringContaining('unknown') });
          expect(mcp.hasRun(scope.runId)).toBe(true);
          close.mockRestore();
          await expect(call('retry')).resolves.toMatchObject({ ok: true });
          expect(launches()).toHaveLength(2);
        }
      } finally {
        finishCleanup.resolve();
        close.mockRestore();
        await mcp.close();
      }
    }, 10_000);

  it('does not dispatch after cancellation while the server handshake is pending', async () => {
    const home = root();
    const fixture = stdioFixture(home, 400);
    const registry = parseExternalMcpRegistry(registryText({fixture:fixture.config}, ['fixture']));
    let stopping = false;
    const scope = {runId:'stopping', profile:'general', reserve:vi.fn(), markTainted:vi.fn(),
      assertRunning: () => { if (stopping) throw new Error('Run stopping'); }};
    const session = new ExternalMcpRun(manager(),registry,scope);
    const call = session.run({callId:'call', tool:'call_tool', args:{name:'fixture__read_info'}},live,signal).catch(error => error);
    await vi.waitFor(() => expect(existsSync(fixture.launches)).toBe(true));
    stopping = true;
    expect(await call).toMatchObject({message:'Run stopping'});
    expect(existsSync(fixture.actions)).toBe(false);
    expect(scope.markTainted).not.toHaveBeenCalled();
  });

  it.each(['before connection', 'during handshake'])('revokes a tool reclassified as write %s', async (when) => {
    const home = root();
    const fixture = stdioFixture(home, 400);
    const file = join(home, 'registry.yaml');
    const readRegistry = () => loadExternalMcpRegistry(home);
    writeFileSync(file, registryText({ fixture: { ...fixture.config, readTools: ['read_info', 'read_other'] } }, ['fixture']), { mode: 0o600 });
    const revoke = () => writeFileSync(file, registryText({ fixture: { ...fixture.config, readTools: ['read_other'], writeTools: ['read_info'],
      writeRequiresApproval: true } }, ['fixture']), { mode: 0o600 });
    const scope = { runId: 'registry-change', profile: 'general', reserve: vi.fn(), markTainted: vi.fn(), assertRunning: live };
    const session = new ExternalMcpRun(manager(), readRegistry(), scope, readRegistry);
    if (when === 'before connection') revoke();
    const call = session.run({ callId: 'call', tool: 'call_tool', args: { name: 'fixture__read_info' } }, live, signal);
    if (when === 'during handshake') {
      await vi.waitFor(() => expect(existsSync(fixture.launches)).toBe(true));
      revoke();
    }
    expect((await call).ok).toBe(false);
    expect(existsSync(fixture.actions)).toBe(false);
    expect(existsSync(fixture.launches)).toBe(when === 'during handshake');
    expect(await session.run({ callId: 'list', tool: 'find_tools', args: { query: '' } }, live, signal)).toMatchObject({ ok: true, data: [{ name: 'fixture__read_other' }] });
  });

  it('gates the real bridge by Run capability and persists taint before external content returns', async () => {
    const home = root();
    const fixture = stdioFixture(home);
    const config = loadConfig({PEGAS_HOME:home, PEGAS_API_TOKEN:'bridge-test'});
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx,new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, new MemoryRepository(tx), tasks);
    const registry = parseExternalMcpRegistry(registryText({fixture:fixture.config}, ['fixture']));
    bridge.setExternalMcp(manager(),registry);
    const now = new Date().toISOString();
    const runId = 'routed-mcp';
    const task = TaskSchema.parse({id:'task-mcp',title:'Fixture',intent:'Read fixture',projectId:null,
      clarifiedGoal:'Read fixture',workspaceMode:{kind:'none'},status:'queued',activeRunId:runId,executorId:'pi',
      mergedAt:null,reopenedCount:0,upstreamTaskIds:[],createdAt:now,updatedAt:now});
    tasks.insertTask(task);
    tasks.writeAheadQueuedRun(task,runId);
    expect(tasks.claimQueuedRun(task.id,runId)).toBe(true);
    const scope = {runId,profile:'general',assertRunning:live,reserve:vi.fn(),
      markTainted: (value: unknown) => ops.setKv(taskExternalTaintKey(task.id),value)};
    const externalMcp = bridge.createExternalMcpRun(scope);
    const issued = bridge.issueCapability(runId,null,task.id,{externalMcp});
    const {secret} = JSON.parse(readFileSync(issued,'utf8'));
    const send = (key: string, label = 'call-tool') => new Promise<{status?: number; body: string}>((resolve,reject) => {
      const data = JSON.stringify({callId:'call',tool:'call_tool',args:{name:'fixture__read_info'}});
      const req = request({socketPath:config.bridgeSocketPath,path:'/bridge/mcp/'+label,method:'POST',
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(data),'x-pegas-cap':key}},res=>{
        let body = '';
        res.setEncoding('utf8').on('data',(chunk:string)=>{body+=chunk;});
        res.on('end',()=>resolve({status:res.statusCode,body}));
      });
      req.on('error',reject);
      req.end(data);
    });
    try {
      await bridge.start();
      expect((await send('wrong-key')).status).toBe(401);
      expect((await send(secret,'find-tools')).status).toBe(400);
      expect(existsSync(fixture.launches)).toBe(false);
      const result = await send(secret);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toMatchObject({ok:true,data:{text:'Fixture observation'}});
      expect(ops.getKv(taskExternalTaintKey(task.id))).toEqual({serverId:'fixture',tool:'read_info'});
      expect(bridge.getExternalMcpReceipt(runId,'call')).toMatchObject({ok:true,outputPreview:'已执行只读外部工具。'});
      bridge.revokeCapability(runId);
      expect((await send(secret)).status).toBe(401);
    } finally {
      await bridge.close();
      tx.close();
    }
  });

  it('uses actual Streamable HTTP, does not follow redirects, and degrades independently', async () => {
    let landed = 0;
    let redirects = 0;
    let calls = 0;
    const origin = await bind(createServer(async (req,res) => {
      if (req.url === '/landing') {
        landed++;
        res.writeHead(500).end();
      } else if (req.url === '/redirect') {
        redirects++;
        res.writeHead(307, {location:'/landing'}).end();
      } else if (req.method !== 'POST') {
        res.writeHead(405).end();
      } else {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const incoming = JSON.parse(Buffer.concat(chunks).toString());
        if (incoming.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        let result = {};
        if (incoming.method === 'initialize') result = {protocolVersion:incoming.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1.0'}};
        if (incoming.method === 'tools/list') result = {tools:[{name:'read_info',inputSchema:{type:'object'}}]};
        if (incoming.method === 'tools/call') {
          calls++;
          result = {content:[{type:'text',text:'HTTP observation'}]};
        }
        res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:incoming.id,result}));
      }
    }));
    const config = (path: string) => ({transport:'streamable_http',url:origin+path,readTools:['read_info']});
    const registry = parseExternalMcpRegistry(registryText({redirect:config('/redirect'), healthy:config('/mcp')},['redirect','healthy']));
    const scope = { runId:'http-run', profile:'general', assertRunning:live, reserve:vi.fn(), markTainted:vi.fn() };
    const session = new ExternalMcpRun(manager(),registry,scope);
    const call = (server: string, callId = server) => session.run({callId,tool:'call_tool',args:{name:server+'__read_info'}},live,signal);
    expect((await call('redirect')).ok).toBe(false);
    expect((await call('redirect','retry')).ok).toBe(false);
    expect(redirects).toBe(1);
    expect(landed).toBe(0);
    expect(await call('healthy')).toMatchObject({ok:true,data:{text:'HTTP observation'}});
    expect(calls).toBe(1);
  });

  it('bounds the entire HTTP handshake while another service remains available', async () => {
    const notified = Promise.withResolvers<void>();
    const calls: string[] = [];
    const origin = await bind(createServer(async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let body = '';
      for await (const chunk of req) body += chunk;
      const incoming = JSON.parse(body);
      if (incoming.method === 'notifications/initialized') {
        if (req.url === '/slow') {
          notified.resolve();
          await delay(5_200, undefined, { ref: false });
        }
        res.writeHead(202).end();
      } else {
        if (incoming.method === 'tools/call') calls.push(req.url!);
        const result = incoming.method === 'initialize'
          ? { protocolVersion: incoming.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : { content: [{ type: 'text', text: 'Healthy observation' }] };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: incoming.id, result }));
      }
    }));
    const registrations = Object.fromEntries(['slow', 'healthy'].map(id => [id, {
      transport: 'streamable_http', url: origin + '/' + id, readTools: ['read_info'],
    }]));
    const registry = parseExternalMcpRegistry(registryText(registrations, ['slow', 'healthy']));
    const mcp = manager();
    const read = (id: string) => mcp.call('deadline', registry.servers.get(id)!, 'read_info', {}, signal, live);
    const started = performance.now();
    const slow = read('slow');
    await notified.promise;
    await expect(read('healthy')).resolves.toMatchObject({ ok: true, content: 'Healthy observation' });
    await expect(slow).resolves.toEqual({ ok: false, state: 'unavailable' });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(calls).toEqual(['/healthy']);
  }, 10_000);

  it.each([false, true])('ends the exact inactive HTTP session with a bounded cleanup (held response: %s)', async held => {
    const actions: Array<{ method?: string; id?: string | string[] }> = [];
    const origin = await bind(createServer(async (req, res) => {
      if (req.method === 'DELETE') {
        actions.push({ method: req.method, id: req.headers['mcp-session-id'] });
        if (!held) res.writeHead(204).end();
        return;
      }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      let body = '';
      for await (const chunk of req) body += chunk;
      const incoming = JSON.parse(body);
      if (incoming.id === undefined) { res.writeHead(202).end(); return; }
      const initial = incoming.method === 'initialize';
      const result = initial
        ? { protocolVersion: incoming.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { content: [{ type: 'text', text: 'Fixture session result' }] };
      res.writeHead(200, { 'content-type': 'application/json', ...(initial ? { 'mcp-session-id': 'inactive-fixture-id' } : {}) })
        .end(JSON.stringify({ jsonrpc: '2.0', id: incoming.id, result }));
    }));
    const registry = parseExternalMcpRegistry(registryText({ fixture: {
      transport: 'streamable_http', url: origin, readTools: ['read_info'], idleTimeoutSec: 1,
    } }, ['fixture']));
    const mcp = manager();
    await expect(mcp.call('inactive-http', registry.servers.get('fixture')!, 'read_info', {}, signal, live)).resolves.toMatchObject({ ok: true });
    expect(actions).toEqual([]);
    await vi.waitFor(() => expect(mcp.hasRun('inactive-http')).toBe(false), { timeout: 3000 });
    expect(actions).toEqual([{ method: 'DELETE', id: 'inactive-fixture-id' }]);
  });

  it('retains an unconfirmed stdio group and retries verification before removing it', async () => {
    const fixture = stdioFixture(root());
    const registry = parseExternalMcpRegistry(registryText({ fixture: { ...fixture.config, idleTimeoutSec: 600 } }, ['fixture']));
    const mcp = manager();
    const runId = 'unconfirmed-cleanup';
    await expect(mcp.call(runId, registry.servers.get('fixture')!, 'read_info', {}, signal, live)).resolves.toMatchObject({ ok: true });
    const child = Number(readFileSync(fixture.launches, 'utf8').trim());
    const close = vi.spyOn(ManagedMcpStdio.prototype, 'close').mockRejectedValueOnce(new Error('Process exit was not confirmed'));
    try {
      expect(await mcp.closeRun(runId)).toMatchObject([{ status: 'rejected' }]);
      expect(mcp.hasRun(runId)).toBe(true);
      expect(processGroupExists(child)).toBe(true);
      await expect(mcp.call(runId, registry.servers.get('fixture')!, 'read_info', {}, signal, live)).resolves.toMatchObject({ ok: true });
      expect(processGroupExists(child)).toBe(false);
      expect(readFileSync(fixture.launches, 'utf8').trim().split('\n')).toHaveLength(2);
      expect(await mcp.closeRun(runId)).toMatchObject([{ status: 'fulfilled' }]);
      expect(mcp.hasRun(runId)).toBe(false);
    } finally {
      close.mockRestore();
      await mcp.closeRun(runId);
    }
  });
});
