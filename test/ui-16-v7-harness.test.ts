import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createPiRpcAdapter } from '../server/src/executor/adapters/pi-rpc-adapter.js';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../packages/contracts/src/index.js';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { ContextAssembler } from '../server/src/domain/context-assembler.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import type { ExecutionRequest, ExecutorEvent } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { WorktreeManager } from '../server/src/executor/worktree-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';
import { readOwnedScope } from '../server/src/executor/git-diff-collector.js';
import { finishManifest, startManifest, undoDelivery, manifestKey, undoKey, type Manifest } from '../server/src/executor/delivery-manifest.js';
import * as deliveryPR from '../server/src/executor/delivery-pr.js';
import * as editor from '../server/src/api/open-workspace-editor.js';
import { publishDeliveryPR } from '../server/src/executor/delivery-pr.js';

const plan = '## 目标\n改进样例。\n## 实施步骤\n1. 更新样例文本。\n## 验收条件\n所有样例均可读取。';
async function fixture(model?: string) {
  const area = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-ui16-')));
  const source = join(area, 'repo');
  mkdirSync(source);
  const git = (...args: string[]) => execFileSync('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  for (const p of ['a.txt', 'deleted.txt', 'kind']) writeFileSync(join(source, p), 'original\n');
  git('add', '.'); git('commit', '-qm', 'fixture');
  git('remote', 'add', 'origin', 'https://github.com/test-owner/sample.git');
  const config = loadConfig({ PEGAS_HOME: join(area, 'data'), PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(config.dbPath);
  const masker = new PrivacyMasker();
  const ops = new OpsRepository(tx), tasks = new TaskRepository(tx, masker), projects = new ProjectRepository(tx);
  const settings = new SettingsService(ops, model ? { PEGAS_LLM_BASE_URL: model + '/v1', PEGAS_LLM_MODEL: 'fixture', PEGAS_LLM_API_KEY: randomUUID() } : {}), sse = new SseHub(), executors = new ExecutorRegistry();
  const alwaysOn = new AlwaysOnRepository(tx);
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, undefined, tasks);
  const contextAssembler = new ContextAssembler(config.memoryDir, config.projectsDir, config.artifactsDir, masker);
  const manager = new RunManager({ stores: { ops, tasks, projects, settings, alwaysOn }, runtime: { config, executors, bridge, contextAssembler },
    workspace: { worktrees: new WorktreeManager(config.worktreesDir) }, control: { sse } });
  const requests: ExecutionRequest[] = [];
  const now = new Date().toISOString();
  projects.upsert(ProjectSchema.parse({ id: 'sample', name: 'Sample', defaultExecutor: 'pi', workspacePaths: [{ alias: 'source', path: source, isPrimary: true }], createdAt: now, updatedAt: now }));
  if (model) { await bridge.start(); executors.register(createPiRpcAdapter(process.env.PEGAS_TEST_REAL_PI!)); }
  else executors.register({ id: 'pi', async healthCheck() { return { ok: true }; }, async startRun(request) {
    requests.push(request);
    const root = request.workingDirectory;
    if (request.approvalPolicy !== 'read_only') {
      writeFileSync(join(root, 'a.txt'), 'delivered\n');
      writeFileSync(join(root, 'new.txt'), Buffer.from([0,255,5]));
      unlinkSync(join(root, 'deleted.txt')); unlinkSync(join(root, 'kind')); symlinkSync('a.txt', join(root, 'kind'));
    }
    return { pgid: null, async cancel() {}, async steer() {}, async resolveApproval() {},
      async *events(): AsyncGenerator<ExecutorEvent> { yield { type: 'completed', summary: request.approvalPolicy === 'read_only' ? plan : '样例已更新。' }; } };
  } });
  const { server } = createApiServer({ config, tx, tasks, projects, ops, settings, executors, alwaysOn, sse, runManager: manager });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const api = (path: string, body?: object) => fetch(origin + path, { method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + config.apiToken, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const completed = async (id: string) => vi.waitFor(() => {
    const task = tasks.getTask(id)!;
    expect(task.status, tasks.getRun(task.activeRunId!)?.errorMessage ?? '').toBe('completed');
  }, { timeout: 8000 });
  return { api, origin, config, tasks, ops, tx, requests, completed, git, async close() {
    if (model) await bridge.close();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); tx.close(); rmSync(area, { recursive: true, force: true });
  } };
}

it('plans read-only, compacts a checkpoint, starts exactly one implementation and restores its precise file versions', async () => {
  const f = await fixture();
  try {
    const msg = { text: '@Sample 更新样例', mode: 'task', planMode: true, clientMessageId: 'plan-fixture' };
    const response = await f.api('/v1/messages', msg);
    const receipt = await response.json();
    expect(response.status, JSON.stringify(receipt)).toBe(201);
    const task = receipt.task.id, run = receipt.task.activeRunId;
    await f.completed(task);
    expect(f.requests[0]?.approvalPolicy).toBe('read_only');
    expect(f.requests[0]?.context.taskBrief).toContain('仅进行只读调研');
    const initial = f.tasks.getTimelineEventById('delivery:' + run)!;
    const prefix = '/v1/tasks/' + task + '/runs/' + run;
    const privateValue = randomUUID();
    f.ops.appendAudit({ taskId: task, runId: run, entryType: 'tool_call', summary: 'read_file access_token=' + privateValue, detail: {} });
    const trace = await (await f.api(prefix + '/trace')).json();
    expect(JSON.stringify(trace)).not.toContain(privateValue);
    expect(trace.tools[0].summary).toContain('[REDACTED]');
    expect(trace.tools).toHaveLength(1);
    expect(trace.prompt.taskAndHistory).toContain('更新样例');
    const compact = await (await f.api(prefix + '/compact', {})).json();
    expect(compact.checkpoint).toContain('更新样例');
    expect((await (await f.api(prefix + '/compact', {})).json()).at).toBe(compact.at);
    expect((await f.api(prefix + '/implement', { digest: 'stale' })).status).toBe(409);
    const start = () => f.api(prefix + '/implement', { digest: initial.metadata.planDigest });
    const replies = await Promise.all([start(), start()]);
    expect(replies.map(r => r.status)).toEqual([200,200]);
    const [a,b] = await Promise.all(replies.map(r => r.json()));
    expect(a.runId).toBe(b.runId);
    await f.completed(task);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]?.approvalPolicy).toBe('ask');
    expect(f.requests[1]?.context.sections?.taskAndHistory).toContain('Previous Progress Checkpoint');
    expect(f.requests[1]?.resumeSessionRef).toBeNull();
    expect(f.tasks.getTimelineEventById(initial.id)?.content).toBe(plan);
    const root = f.requests[1]!.workingDirectory;
    const delivery = '/v1/tasks/' + task + '/deliveries/' + a.runId;
    const scope = await (await f.api(delivery + '/preview')).json();
    expect(scope.paths).toEqual(['a.txt','deleted.txt','kind','new.txt']);
    expect(scope.target).toBe('test-owner/sample → main');
    const undo = () => f.api(delivery + '/undo', { digest: scope.digest });
    writeFileSync(join(root, 'new.txt'), 'user changes');
    expect((await undo()).status).toBe(409);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('delivered\n');
    writeFileSync(join(root,'new.txt'), Buffer.from([0,255,5]));
    const manifest = f.ops.getKv<Manifest>(manifestKey(a.runId))!;
    // Simulate a crash after the first filesystem operation but before its completion receipt.
    f.ops.setKv(undoKey(manifest), { state: 'writing', attempted: 1 });
    unlinkSync(join(root,'new.txt'));
    expect((await undo()).status).toBe(409);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('delivered\n');
    expect(readFileSync(join(root, 'new.txt'))).toEqual(Buffer.from([0,255,5]));
    expect(readlinkSync(join(root,'kind'))).toBe('a.txt');
    expect((await undo()).status).toBe(200);
    expect((await undo()).status).toBe(200);
    expect(readFileSync(join(root, 'kind'), 'utf8')).toBe('original\n');
    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect(readFileSync(join(root, 'deleted.txt'), 'utf8')).toBe('original\n');
    expect(f.tasks.listArtifactsByTask(task).some(v => v.runId === a.runId && v.kind === 'diff')).toBe(true);
  } finally { await f.close(); }
}, 25000);

it('publishes only the confirmed delta and recovers a lost PR response on an existing branch', async () => {
  const f = await fixture();
  try {
    const old = Buffer.from('original\n');
    const blob = f.git('rev-parse', 'HEAD:a.txt');
    const after = Buffer.from('updated\n').toString('base64');
    const m: Manifest = { runId: 'run-pr', root: '', scope: '', head: f.git('rev-parse', 'HEAD'), digest: 'f'.repeat(64),
      changes: [{ path: 'a.txt', before: { mode: '100644', data: old.toString('base64') }, after: { mode: '100644', data: after } }] };
    const head = 'pegas/delivery-' + m.digest.slice(0,24);
    const url = 'https://github.com/test-owner/sample/pull/7';
    let pushed = false, created = 0, drift = true;
    const send = async (endpoint: string, body?: any): Promise<any> => {
      if (endpoint.includes('/branches/')) return { commit: { sha: m.head, commit: { tree: { sha: 'base-tree' } } } };
      if (endpoint.includes('?recursive=1')) return { sha: 'base-tree', tree: [{ path: 'a.txt', mode: '100644', sha: drift ? 'other' : blob }] };
      if (endpoint.endsWith('/blobs')) { expect(body).toEqual({ content: after, encoding: 'base64' }); return { sha: 'blob' }; }
      if (endpoint.endsWith('/trees')) { expect(body.tree).toEqual([{ path: 'a.txt', mode:'100644', type:'blob', sha:'blob' }]); return { sha: 'new-tree' }; }
      if (endpoint.endsWith('/commits')) return { sha: 'commit' };
      if (endpoint.includes('/matching-refs/')) return pushed ? [{ ref: 'refs/heads/' + head, object: {sha:'commit'} }] : [];
      if (endpoint.endsWith('/refs')) { expect(pushed).toBe(false); pushed = true; return {}; }
      if (endpoint.includes('/pulls?')) return created ? [{ head:{sha:'commit'}, html_url:url }] : [];
      if (endpoint.endsWith('/pulls')) { expect(body.draft).toBe(true); created++; throw new Error('lost response'); }
      throw new Error('unexpected ' + endpoint);
    };
    const execute = () => publishDeliveryPR(f.ops, m, 'test-owner/sample','main', () => {}, send);
    await expect(execute()).rejects.toThrow('变化');
    expect(pushed).toBe(false); drift = false;
    await expect(execute()).rejects.toThrow('lost response');
    await expect(execute()).resolves.toBe(url);
    await expect(execute()).resolves.toBe(url);
    expect(created).toBe(1);
  } finally { await f.close(); }
});

it.skipIf(!process.env.PEGAS_TEST_CHROMIUM)('uses the production Web composer, plan buttons, Context and Diff actions', async () => {
  const f = await fixture();
  const root = new URL('../web/', import.meta.url);
  const vitePkg = createRequire(new URL('package.json', root)).resolve('vite/package.json');
  const { createServer } = await import(new URL('dist/node/index.js', pathToFileURL(vitePkg)).href);
  const web = await createServer({ root: fileURLToPath(root), server: { host:'127.0.0.1', port:0, hmr:false, proxy:{ '/v1': f.origin } } });
  try {
    await web.listen();
    const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright');
    const browser = await chromium.launch({ executablePath: process.env.PEGAS_TEST_CHROMIUM });
    try {
      const context = await browser.newContext({ permissions:['clipboard-read','clipboard-write'] });
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      await page.addInitScript((v: string) => localStorage.setItem('pegas_api_token',v), f.config.apiToken);
      const url = web.resolvedUrls.local[0];
      await page.goto(url, {waitUntil:'domcontentloaded'});
      await page.getByRole('button',{ name:'仅出方案' }).click();
      await page.getByPlaceholder(/随便说点什么/).fill('@Sample 更新样例');
      await page.getByRole('button',{name:'发送消息'}).click();
      const receipt = page.getByRole('region',{name:'实施方案'});
      await receipt.getByRole('button',{name:'方案详情'}).press('Space');
      await receipt.getByText(/## 验收条件/).waitFor();
      const taskId = f.requests[0]!.taskId;
      await receipt.getByRole('button',{name:'按此方案执行'}).press('Enter');
      await vi.waitFor(() => expect(f.requests).toHaveLength(2), {timeout:6000});
      await f.completed(taskId);
      await page.goto(url+'?task='+taskId,{waitUntil:'domcontentloaded'});
      await page.getByText('Context 与详情', {exact:false}).first().click();
      await page.getByRole('button',{name:'压缩上下文'}).click();
      await page.getByText(/已保存 progress.md/).waitFor();
      await page.getByRole('button',{name:'复制诊断 Trace'}).click();
      await page.getByText('已复制脱敏诊断 Trace。').waitFor();
      expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())).runId).toBe(f.requests[1]!.runId);
      await page.getByRole('button',{name:'关闭 Context'}).click();
      await page.getByRole('button',{name:'查看本轮 Diff', exact:false}).first().click();
      await page.getByRole('button',{name:'宽幅预览'}).last().click();
      const diff = page.getByRole('dialog',{name:/Diff 预览/});
      const opening = vi.spyOn(editor, 'openWorkspaceInEditor').mockResolvedValue();
      try {
        await diff.getByRole('button',{name:'编辑器打开'}).click();
        await diff.getByText('已请求编辑器打开工作区。').waitFor();
        expect(opening).toHaveBeenCalledWith(f.requests[1]!.workingDirectory);
      } finally { opening.mockRestore(); }
      const modal = page.getByRole('dialog',{name:'确认交付操作'});
      const draftUrl = 'https://github.com/test-owner/sample/pull/7';
      const publish = vi.spyOn(deliveryPR, 'publishDeliveryPR').mockResolvedValue(draftUrl);
      try {
        const create = diff.getByRole('button',{name:'创建 PR'});
        await create.click();
        await modal.getByText('test-owner/sample → main').waitFor();
        await modal.getByRole('button',{name:'取消'}).click();
        expect(publish).not.toHaveBeenCalled();
        await create.click();
        await modal.getByRole('button',{name:'确认创建 PR'}).press('Enter');
        const link = diff.getByRole('link',{name:'查看 PR'});
        await link.waitFor();
        expect(await link.getAttribute('href')).toBe(draftUrl);
        expect(publish).toHaveBeenCalledTimes(1);
        expect(publish.mock.calls[0]!.slice(2,4)).toEqual(['test-owner/sample','main']);
      } finally { publish.mockRestore(); }
      await diff.getByRole('button',{name:'撤销改动'}).click();
      await modal.getByText('deleted.txt', {exact:true}).waitFor();
      await modal.getByRole('button',{name:'确认撤销'}).press('Enter');
      await diff.getByText('本轮改动已撤销。').waitFor();
      expect(readFileSync(join(f.requests[1]!.workingDirectory,'a.txt'),'utf8')).toBe('original\n');
    } finally { await browser.close(); }
  } finally { await web.close(); await f.close(); }
}, 40000);

it.skipIf(!process.env.PEGAS_TEST_REAL_PI)('switches a live Pi plan to a compact window at the next request and keeps the original history', async () => {
  const calls: Array<{ messages: unknown[]; tools: { function: { name: string } }[] }> = [];
  let release!: () => void;
  const gate = new Promise<void>(ok => { release = ok; });
  const gateway = httpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk.toString();
    const prompt = JSON.parse(body);
    calls.push(prompt);
    const n = calls.length;
    if (n === 3) await gate;
    const delta = n <= 3 ? { role: 'assistant', content: n === 1 ? 'old-context-sentinel' : '正在读取。',
      tool_calls: [{ index: 0, id: 'call_' + n, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) } }] }
      : { role: 'assistant', content: plan };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [part, reason] of [[delta, null], [{}, n <= 3 ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'plan-' + n, object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: part, finish_reason: reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(ok => gateway.listen(0, '127.0.0.1', ok));
  const f = await fixture('http://127.0.0.1:' + (gateway.address() as AddressInfo).port);
  try {
    const r = await (await f.api('/v1/messages', {text:'@Sample 研究样例', mode:'task', planMode:true, clientMessageId:'real-plan'})).json();
    const task = r.task.id, run = r.task.activeRunId;
    await vi.waitFor(() => expect(calls.length, f.tasks.getRun(run)?.errorMessage ?? '').toBe(3), {timeout:15000});
    expect(calls[0]!.tools.map(t => t.function.name)).not.toContain('edit_file');
    const response = await f.api('/v1/tasks/' + task + '/runs/' + run + '/compact', {});
    expect(response.ok, await response.text()).toBe(true);
    release();
    await f.completed(task);
    expect(JSON.stringify(calls[2]!.messages)).toContain('old-context-sentinel');
    expect(JSON.stringify(calls[3]!.messages)).toContain('progress.md');
    expect(JSON.stringify(calls[3]!.messages)).not.toContain('old-context-sentinel');
    expect(f.tasks.listAuditByTask(task).filter(e => e.entryType === 'tool_call')).toHaveLength(3);
    expect(f.tasks.getTimelineEventById('delivery:' + run)?.metadata.planDigest).toBeTruthy();
  } finally {
    release(); await f.close(); gateway.closeAllConnections(); await new Promise<void>(ok => gateway.close(() => ok()));
  }
}, 30000);

it('restores a nested file/tree type transition and leaves unrelated user files in place on conflict', async () => {
  const f = await fixture();
  try {
    const root = f.git('rev-parse','--show-toplevel');
    const scope = readOwnedScope(root)!;
    startManifest(f.ops, 'tree-change', root, scope);
    unlinkSync(join(root,'kind'));
    mkdirSync(join(root,'kind/nested'), { recursive: true });
    writeFileSync(join(root, 'kind/nested/child'), 'new');
    finishManifest(f.ops,'tree-change', root, scope);
    const m = f.ops.getKv<Manifest>(manifestKey('tree-change'))!;
    expect(m.changes.map(c => c.path)).toEqual(['kind','kind/nested','kind/nested/child']);
    writeFileSync(join(root,'kind/nested/note'), 'user');
    expect(() => undoDelivery(f.ops,m,() => {})).toThrow('其他文件');
    expect(readFileSync(join(root,'kind/nested/child'),'utf8')).toBe('new');
    unlinkSync(join(root,'kind/nested/note'));
    undoDelivery(f.ops,m,() => {});
    expect(readFileSync(join(root,'kind'),'utf8')).toBe('original\n');
  } finally { await f.close(); }
});

it('preserves a concurrent user edit when compensating an interrupted undo', async () => {
  const f = await fixture();
  try {
    const root = f.git('rev-parse','--show-toplevel');
    const scope = readOwnedScope(root)!;
    startManifest(f.ops,'interrupted',root,scope);
    for (const path of ['a.txt','kind']) writeFileSync(join(root,path),'delivered');
    finishManifest(f.ops,'interrupted',root,scope);
    const m = f.ops.getKv<Manifest>(manifestKey('interrupted'))!;
    let calls = 0;
    const authorize = () => {
      if (++calls === 3) { writeFileSync(join(root,'a.txt'),'user'); throw new Error('injected interruption'); }
    };
    expect(() => undoDelivery(f.ops,m,authorize)).toThrow('人工复核');
    expect(readFileSync(join(root,'a.txt'),'utf8')).toBe('user');
    expect(readFileSync(join(root,'kind'),'utf8')).toBe('delivered');
    expect(() => undoDelivery(f.ops,m,() => {})).toThrow('人工复核');
  } finally { await f.close(); }
});
