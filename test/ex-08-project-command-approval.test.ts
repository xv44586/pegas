import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectSchema, type ProjectCheckRuleScope, type Task } from '../packages/contracts/src/index.js';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { formatTelegramApproval } from '../server/src/channels/telegram/approval-notice.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { taskExternalTaintKey } from '../server/src/mcp/external-mcp-run.js';
import { listProjectCheckRules } from '../server/src/executor/project-check-rules.js';
import { recordApprovalLock } from '../server/src/domain/approval-lock.js';
import type { ExecutionRequest, ExecutorEvent } from '../server/src/executor/adapter.js';
import { projectCommandTicketKey, type ProjectCommandPlan } from '../server/src/executor/project-command-approval.js';
import * as docker from '../server/src/executor/project-check-docker.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { runInputKey } from '../server/src/scheduler/approval-resume.js';
import { WorktreeManager } from '../server/src/executor/worktree-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

async function withCommandApproval(test: (fixture: {
  task: Task; ops: OpsRepository; tasks: TaskRepository; tx: TransactionManager;
  approval: { id: string; payloadDigest: string; payloadPreview: string; ruleScope?: ProjectCheckRuleScope };
  decide: (decision: 'approved' | 'rejected', digest?: string, note?: string, remember?: string) => Promise<Response>;
  request: (path: string, method?: string, body?: object) => Promise<Response>;
  homeDir: string; dbPath: string; origin: string; token: string;
  forwarded: ExecutionRequest[]; commands: string[];
}) => Promise<void>, options: { invalidArgument?: string; rememberable?: boolean; dockerImage?: string } = {}) {
  const { invalidArgument, rememberable, dockerImage } = options;
  const area = await realpath(await mkdtemp(join(tmpdir(), 'pegas-project-command-')));
  const config = loadConfig({
    PEGAS_HOME: join(area, 'data'), PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1',
    PEGAS_V3_CHECKS_SOCKET: dockerImage ? process.env.PEGAS_V3_CHECKS_SOCKET : join(area, 'unused-engine.sock'),
    PEGAS_V3_CHECKS_DOCKER_BIN: dockerImage ? process.env.PEGAS_V3_CHECKS_DOCKER_BIN : process.execPath,
  });
  const tx = new TransactionManager(config.dbPath);
  const masker = new PrivacyMasker();
  const tasks = new TaskRepository(tx, masker);
  const projects = new ProjectRepository(tx);
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  const settings = new SettingsService(ops, {});
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, undefined, tasks);
  const manager = new RunManager({
    stores: { projects, tasks, ops, settings },
    runtime: { config, executors, bridge },
    workspace: { worktrees: new WorktreeManager(config.worktreesDir) },
    control: { sse },
  });
  const { server } = createApiServer({ config, tx, projects, tasks, ops, sse, settings, executors, runManager: manager });
  const source = join(area, 'project');
  const forwarded: ExecutionRequest[] = [];
  const commands: string[] = [];
  const engine = dockerImage ? undefined : vi.spyOn(docker, 'runDockerProjectCheck').mockImplementation(async ({ authorize, argv }) => {
    await authorize();
    commands.push(argv[1]!);
    return { exitCode: 0, output: 'Fixture check passed.', timedOut: false };
  });
  executors.register({ id: 'pi', async healthCheck() { return { ok: true }; }, async startRun(request) {
    forwarded.push(request);
    await writeFile(join(request.workingDirectory, 'version.txt'), 'The worker prepared this version.');
    return {
      pgid: 1, async cancel() {}, async steer() {}, async resolveApproval() {},
      async *events(): AsyncGenerator<ExecutorEvent> { yield { type: 'completed', summary: 'Worker report retained.' }; },
    };
  } });
  try {
    await mkdir(source);
    const git = (...args: string[]) => execFileSync('git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args]);
    git('init', '-qb', 'main');
    await writeFile(join(source, 'version.txt'), 'Original project version.');
    if (dockerImage) {
      await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node test.cjs' } }));
      await writeFile(join(source, 'test.cjs'), "require('node:assert/strict').equal(require('node:fs').readFileSync('version.txt','utf8'),'The worker prepared this version.'); console.log('AO-11 actual pnpm test passed');");
      git('add', 'package.json', 'test.cjs');
    }
    git('add', 'version.txt');
    git('commit', '-qm', 'Initial');
    const image = dockerImage ?? `sha256:${'a'.repeat(64)}`;
    await writeFile(join(config.homeDir, 'v3-project-checks.json'), JSON.stringify({ projects: { project: {
      name: 'Standard', image, command: ['/bin/echo', 'standard'],
      additionalChecks: [{ id: 'extra', name: 'Extra', image, command: rememberable ? ['/usr/local/bin/pnpm', 'test'] : ['/bin/echo', invalidArgument ?? 'enrolled'], preauthorize: true }],
    } } }));
    const now = new Date().toISOString();
    const task: Task = {
      id: 'command-fixture', title: 'Prepare a fixture', intent: 'Prepare a fixture', projectId: 'project',
      executorId: 'pi', status: 'running', activeRunId: 'run-parent', clarifiedGoal: null,
      workspaceMode: { kind: 'git_worktree', repoPath: source, baseBranch: 'main' },
      mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now,
    };
    projects.upsert(ProjectSchema.parse({ id: 'project', name: 'Fixture', defaultExecutor: 'pi',
      workspacePaths: [{ alias: 'source', path: source, isPrimary: true }], createdAt: now, updatedAt: now }));
    tasks.insertTask(task);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/approvals`;
    const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };
    await manager.startRun(task, 'run-parent');
    if (invalidArgument !== undefined) {
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('failed'));
      expect(tasks.getRun('run-parent')?.errorMessage).toContain('完整展示');
      expect((await (await fetch(base, { headers })).json()).approvals).toEqual([]);
      expect(commands).toEqual([]);
      return;
    }
    await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('waiting_approval'), { timeout: 6_000 });
    const { approvals: [approval] } = await (await fetch(base, { headers })).json();
    expect(approval.id).toMatch(/^project-command:/);
    expect(approval.payloadPreview).toContain(rememberable ? '/usr/local/bin/pnpm' : 'enrolled');
    expect(approval.payloadDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(commands).toEqual([]);
    expect(tasks.listArtifactsByTask(task.id)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'diff', runId: 'run-parent' })]));
    await test({ task, ops, tasks, tx, approval, forwarded, commands, dbPath: config.dbPath, homeDir: config.homeDir,
      origin: new URL(base).origin, token: config.apiToken,
      request: (path, method = 'GET', body) => fetch(new URL(path, base), { headers, method, body: body && JSON.stringify(body) }),
      decide: (decision, expectedPayloadDigest, note, rememberCheckScope) => fetch(`${base}/${encodeURIComponent(approval.id)}/resolve`, {
        method: 'POST', headers, body: JSON.stringify({ decision, expectedPayloadDigest, note, rememberCheckScope }),
      }),
    });
    expect(await readFile(join(source, 'version.txt'), 'utf8')).toBe('Original project version.');
  } finally {
    engine?.mockRestore();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    await rm(area, { recursive: true, force: true });
  }
}

describe('EX-08 project command approval', () => {
  it.each([['right-to-left override', '\u202e'], ['Arabic letter mark', '\u061c']])(
    'rejects a command preview containing %s before launch', async (_name, control) => {
    await withCommandApproval(async () => { throw new Error('Invalid preview created an approval.'); }, { invalidArgument: `left${control}right` });
  });

  it('revokes approval of legacy bidi previews even if the original digest matches', async () => {
    await withCommandApproval(async ({ tx, ops, approval, decide, commands, tasks, task }) => {
      const key = `approval.project_command.${approval.id}`;
      const stored = ops.getKv<{ plan: ProjectCommandPlan }>(key)!;
      const argument = 'left\u202eright';
      stored.plan.checks[1]!.command[1] = argument;
      ops.setKv(key, stored);
      const body = JSON.parse(approval.payloadPreview);
      body.decisionContext.rawDetail = body.decisionContext.rawDetail.replace('enrolled', argument);
      body.planDigest = createHash('sha256').update(JSON.stringify(stored.plan)).digest('hex');
      const payloadPreview = JSON.stringify(body);
      tx.db.prepare('UPDATE approvals SET payload_preview = ? WHERE id = ?').run(payloadPreview, approval.id);
      const current = ops.getApproval(approval.id)!;
      const lock = recordApprovalLock(ops, approval.id, current);
      expect(formatTelegramApproval(ops, approval.id).review).toBeUndefined();
      expect((await decide('approved', lock.sha256)).status).toBe(409);
      expect(tasks.getTask(task.id)?.status).toBe('waiting_approval');
      expect(commands).toEqual([]);
    });
  });

  it('binds one decision to the original worktree and delivers without replaying the model', async () => {
    await withCommandApproval(async ({ task, ops, tasks, approval, decide, forwarded, commands }) => {
      const preview = formatTelegramApproval(ops, approval.id);
      expect(preview.text).toContain('["/bin/echo","enrolled"]');
      expect(preview.text).toMatch(/源码摘要 [a-f0-9]{64}/);
      expect(preview.review).toMatchObject({ approvalId: approval.id, taskId: task.id, digest: approval.payloadDigest });
      expect((await decide('approved')).status).toBe(409);
      expect((await decide('approved', 'f'.repeat(64))).status).toBe(409);
      const input = { attachments: [{ id: 'attachment-fixture', path: 'unavailable-attachment.txt' }] };
      ops.setKv(runInputKey('run-parent'), input);
      const responses = await Promise.all([decide('approved', approval.payloadDigest), decide('approved', approval.payloadDigest)]);
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
      const { resumedRunId } = await responses.find(({ ok }) => ok)!.json();
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('completed'), { timeout: 6_000 });
      expect(forwarded).toHaveLength(1);
      expect(commands).toEqual(['standard', 'enrolled']);
      expect(formatTelegramApproval(ops, approval.id).review).toBeUndefined();
      expect(ops.getKv(projectCommandTicketKey(resumedRunId))).toMatchObject({ state: 'claimed', approvalId: approval.id });
      expect(ops.getKv(runInputKey(resumedRunId))).toEqual(input);
      expect(tasks.getRun(resumedRunId)).toMatchObject({ pgid: null, parentRunId: 'run-parent', summary: expect.stringContaining('Worker report retained.') });
      expect(tasks.getRun(resumedRunId)?.worktreePath).toBe(tasks.getRun('run-parent')?.worktreePath);
    });
  });

  it('rejects changed code before launching the first approved check', async () => {
    await withCommandApproval(async ({ task, tasks, approval, decide, commands }) => {
      await writeFile(join(tasks.getRun('run-parent')!.worktreePath!, 'version.txt'), 'Not the approved source.');
      const response = await decide('approved', approval.payloadDigest);
      expect(response.status).toBe(200);
      const { resumedRunId } = await response.json();
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('failed'), { timeout: 6_000 });
      expect(commands).toEqual([]);
      expect(tasks.getRun(resumedRunId)?.errorMessage).toContain('工作区版本');
      expect(tasks.listArtifactsByTask(task.id)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'diff', runId: resumedRunId })]));
    });
  });

  it('continues with the reason and drops extra checks for the same turn', async () => {
    await withCommandApproval(async ({ task, tasks, decide, forwarded, commands }) => {
      expect((await decide('rejected', undefined, '仅执行必需检查')).status).toBe(200);
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('completed'), { timeout: 6_000 });
      expect(forwarded).toHaveLength(2);
      expect(forwarded[1]!.context.taskBrief).toContain('仅执行必需检查');
      expect(commands).toEqual(['standard']);
    });
  });
});

describe('AO-11 project check rules', () => {
  it('saves once with the approval, reuses only in the bound worktree, and asks again after revocation', async () => {
    await withCommandApproval(async ({ task, tasks, approval, decide, request, commands, dbPath }) => {
      const scope = approval.ruleScope!;
      expect(scope).toMatchObject({ tool: 'project_check', projectId: task.projectId, root: tasks.getRun('run-parent')?.worktreePath });
      expect((await decide('approved', approval.payloadDigest, undefined, 'stale')).status).toBe(409);
      const decideOnce = () => decide('approved', approval.payloadDigest, undefined, scope.digest);
      expect((await Promise.all([decideOnce(), decideOnce()])).map(r => r.status).sort()).toEqual([200, 409]);
      const { rules } = await (await request('/v1/project-check-rules')).json();
      expect(rules).toHaveLength(1);
      const db = new TransactionManager(dbPath);
      try { expect(listProjectCheckRules(new OpsRepository(db))).toEqual(rules); } finally { db.close(); }
      const wait = (status: Task['status']) => vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe(status), { timeout: 6000 });
      await wait('completed');
      const rework = async () => expect((await request('/v1/tasks/' + task.id + '/reopen', 'POST', { instruction: '再检查一次' })).status).toBe(200);
      await rework();
      await wait('completed');
      expect(commands).toEqual(['standard', 'test', 'standard', 'test']);
      expect(tasks.listAuditByTask(task.id, 60).some(row => row.entryType === 'project_check'
        && JSON.parse(row.detailJson).ruleId === rules[0].id)).toBe(true);
      for (let i = 0; i < 2; i++) expect((await request('/v1/project-check-rules/' + rules[0].id, 'DELETE')).status).toBe(200);
      await rework();
      await wait('waiting_approval');
      expect(commands).toHaveLength(4);
    }, { rememberable: true });
  }, 20000);

  it.each(['taint', 'read_only', 'switched branch', 'replaced directory', 'changed arguments'] as const)('rejects a previously displayed scope after %s', async cause => {
    await withCommandApproval(async ({ task, ops, approval, decide, homeDir }) => {
      const scope = approval.ruleScope!;
      if (cause === 'taint') ops.setKv(taskExternalTaintKey(task.id), { serverId: 'fixture', tool: 'read' });
      else if (cause === 'read_only') ops.setKv('run.workspace_policy.run-parent', 'read_only');
      else if (cause === 'switched branch') execFileSync('git', ['-C', scope.root, 'switch', '-qc', 'changed']);
      else if (cause === 'replaced directory') {
        await rename(scope.root, scope.root + '-previous');
        await mkdir(scope.root);
      } else {
        const path = join(homeDir, 'v3-project-checks.json');
        const profile = JSON.parse(await readFile(path, 'utf8'));
        profile.projects.project.additionalChecks[0].command.push('--changed');
        await writeFile(path, JSON.stringify(profile));
      }
      expect((await decide('approved', approval.payloadDigest, undefined, scope.digest)).status).toBe(409);
      expect(ops.getApproval(approval.id)?.status).toBe('pending');
      expect(listProjectCheckRules(ops)).toEqual([]);
    }, { rememberable: true });
  });

  it('rolls back the saved rule when resolving the approval fails', async () => {
    await withCommandApproval(async ({ approval, decide, ops, tx, commands }) => {
      tx.db.exec("CREATE TRIGGER fail_resolution BEFORE UPDATE OF status ON approvals BEGIN SELECT RAISE(ABORT, 'rollback fixture'); END");
      expect((await decide('approved', approval.payloadDigest, undefined, approval.ruleScope!.digest)).ok).toBe(false);
      expect(listProjectCheckRules(ops)).toEqual([]);
      expect(ops.getApproval(approval.id)?.status).toBe('pending');
      expect(commands).toEqual([]);
    }, { rememberable: true });
  });

  it.each(['taint', 'image'] as const)('returns to explicit approval when %s changes after saving', async cause => {
    await withCommandApproval(async ({ approval, decide, ops, task, tasks, homeDir, request, commands }) => {
      expect((await decide('approved', approval.payloadDigest, undefined, approval.ruleScope!.digest)).ok).toBe(true);
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('completed'), { timeout: 6000 });
      if (cause === 'taint') ops.setKv(taskExternalTaintKey(task.id), { serverId: 'fixture', tool: 'read' });
      else {
        const path = join(homeDir, 'v3-project-checks.json');
        const profile = JSON.parse(await readFile(path, 'utf8'));
        profile.projects.project.additionalChecks[0].image = 'sha256:' + 'b'.repeat(64);
        await writeFile(path, JSON.stringify(profile));
      }
      expect((await request('/v1/tasks/' + task.id + '/reopen', 'POST', { instruction: '复验' })).ok).toBe(true);
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('waiting_approval'), { timeout: 6000 });
      expect(commands).toEqual(['standard', 'test']);
    }, { rememberable: true });
  });

  it('checks revocation again at container dispatch', async () => {
    await withCommandApproval(async ({ task, tasks, approval, decide, request, commands, ops }) => {
      expect((await decide('approved', approval.payloadDigest, undefined, approval.ruleScope!.digest)).ok).toBe(true);
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('completed'), { timeout: 6000 });
      const [rule] = listProjectCheckRules(ops);
      let revoked = false;
      vi.mocked(docker.runDockerProjectCheck).mockImplementationOnce(async ({ authorize }) => {
        expect((await request('/v1/project-check-rules/' + rule!.id, 'DELETE')).ok).toBe(true);
        revoked = true;
        await authorize();
        commands.push('unexpected dispatch');
        return { exitCode: 0, output: '', timedOut: false };
      });
      expect((await request('/v1/tasks/' + task.id + '/reopen', 'POST', { instruction: '复验撤销' })).ok).toBe(true);
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('failed'), { timeout: 6000 });
      expect(revoked).toBe(true);
      expect(commands).toEqual(['standard', 'test']);
      expect(listProjectCheckRules(ops)).toEqual([]);
    }, { rememberable: true });
  });

  it.skipIf(!process.env.PEGAS_TEST_CHECK_RULE_IMAGE)('runs actual pnpm test in the fixed local image on a rule hit', async () => {
    await withCommandApproval(async ({ tasks, task, ops, approval, decide, request }) => {
      expect((await decide('approved', approval.payloadDigest, undefined, approval.ruleScope!.digest)).ok).toBe(true);
      const waitForCompletion = () => vi.waitFor(() => {
        const current = tasks.getTask(task.id)!;
        expect(current.status, tasks.getRun(current.activeRunId!)?.errorMessage ?? '').toBe('completed');
      }, { timeout: 20000 });
      await waitForCompletion();
      expect((await request('/v1/tasks/' + task.id + '/reopen', 'POST', { instruction: '再次运行隔离检查' })).ok).toBe(true);
      await waitForCompletion();
      const [rule] = listProjectCheckRules(ops);
      const reports = tasks.listAuditByTask(task.id, 60).filter(row => row.entryType === 'project_check')
        .map(row => JSON.parse(row.detailJson)).filter(report => report.ruleId === rule!.id);
      expect(reports).toHaveLength(2);
      expect(reports).toContainEqual(expect.objectContaining({ checkId: 'extra', status: 'passed', exitCode: 0,
        image: process.env.PEGAS_TEST_CHECK_RULE_IMAGE, outputPreview: expect.stringContaining('AO-11 actual pnpm test passed') }));
      expect((await request('/v1/project-check-rules/' + rule!.id, 'DELETE')).ok).toBe(true);
    }, { rememberable: true, dockerImage: process.env.PEGAS_TEST_CHECK_RULE_IMAGE });
  }, 60000);

  it.skipIf(!process.env.PEGAS_TEST_CHROMIUM)('confirms, cancels and revokes a check rule from the real Web shell', async () => {
    await withCommandApproval(async ({ origin, token, approval, ops, commands, task, tasks }) => {
      const webRoot = new URL('../web/', import.meta.url);
      const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright') as typeof import('../server/node_modules/playwright');
      const vitePackage = createRequire(new URL('package.json', webRoot)).resolve('vite/package.json');
      const { createServer } = await import(new URL('dist/node/index.js', pathToFileURL(vitePackage)).href) as typeof import('../web/node_modules/vite');
      const web = await createServer({ root: fileURLToPath(webRoot), server: {
        host: '127.0.0.1', port: 0, hmr: false, proxy: { '/v1': { target: origin, changeOrigin: true } },
      } });
      try {
        await web.listen();
        const chrome = await chromium.launch({ executablePath: process.env.PEGAS_TEST_CHROMIUM });
        try {
          const page = await chrome.newPage();
          page.setDefaultTimeout(6000);
          await page.addInitScript(value => localStorage.setItem('pegas_api_token', value), token);
          await page.goto(web.resolvedUrls!.local[0]!, { waitUntil: 'domcontentloaded' });
          const remember = page.getByRole('button', { name: '本项目始终允许…' });
          const dialog = page.getByRole('dialog', { name: '确认项目检查规则' });
          await remember.click();
          await dialog.getByText(approval.ruleScope!.root, { exact: true }).waitFor();
          for (const check of approval.ruleScope!.checks) {
            await dialog.getByText(JSON.stringify(check.command), { exact: true }).waitFor();
            expect(await dialog.getByText(check.image, { exact: true }).count()).toBeGreaterThan(0);
          }
          await page.keyboard.press('Escape');
          await dialog.waitFor({ state: 'hidden' });
          expect(listProjectCheckRules(ops)).toEqual([]);
          expect(commands).toEqual([]);
          await remember.click();
          await dialog.getByRole('button', { name: '保存规则并批准本次' }).click();
          await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('completed'), { timeout: 6000 });
          expect(listProjectCheckRules(ops)).toHaveLength(1);
          await page.getByRole('button', { name: /设置与用量/ }).click();
          await page.getByRole('button', { name: '通道与安全' }).click();
          const settings = page.getByRole('region', { name: '项目检查规则' });
          await settings.getByText(/project · Standard、Extra/).click();
          await settings.getByText(approval.ruleScope!.root, { exact: true }).waitFor();
          await settings.getByRole('button', { name: '撤销规则' }).click();
          await settings.getByText('尚未保存规则。').waitFor();
          expect(listProjectCheckRules(ops)).toEqual([]);
        } finally { await chrome.close(); }
      } finally { await web.close(); }
    }, { rememberable: true });
  }, 30000);

  it('rejects persistence for other registered commands', async () => {
    await withCommandApproval(async ({ ops, approval, decide }) => {
      expect(approval.ruleScope).toBeUndefined();
      expect((await decide('approved', approval.payloadDigest, undefined, 'forged')).status).toBe(409);
      expect(listProjectCheckRules(ops)).toEqual([]);
    });
  });
});
