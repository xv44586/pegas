import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectSchema, type Task } from '../packages/contracts/src/index.js';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { formatTelegramApproval } from '../server/src/channels/telegram/approval-notice.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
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
  approval: { id: string; payloadDigest: string; payloadPreview: string };
  decide: (decision: 'approved' | 'rejected', digest?: string, note?: string) => Promise<Response>;
  forwarded: ExecutionRequest[]; commands: string[];
}) => Promise<void>, invalidArgument?: string) {
  const area = await realpath(await mkdtemp(join(tmpdir(), 'pegas-project-command-')));
  const config = loadConfig({
    PEGAS_HOME: join(area, 'data'), PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1',
    PEGAS_V3_CHECKS_SOCKET: join(area, 'unused-engine.sock'), PEGAS_V3_CHECKS_DOCKER_BIN: process.execPath,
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
  const { server } = createApiServer({ config, tx, projects, tasks, ops, sse, executors, runManager: manager });
  const source = join(area, 'project');
  const forwarded: ExecutionRequest[] = [];
  const commands: string[] = [];
  const engine = vi.spyOn(docker, 'runDockerProjectCheck').mockImplementation(async ({ authorize, argv }) => {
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
    git('add', 'version.txt');
    git('commit', '-qm', 'Initial');
    const image = `sha256:${'a'.repeat(64)}`;
    await writeFile(join(config.homeDir, 'v3-project-checks.json'), JSON.stringify({ projects: { project: {
      name: 'Standard', image, command: ['/bin/echo', 'standard'],
      additionalChecks: [{ id: 'extra', name: 'Extra', image, command: ['/bin/echo', invalidArgument ?? 'enrolled'], preauthorize: true }],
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
    expect(approval.payloadPreview).toContain('enrolled');
    expect(approval.payloadDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(commands).toEqual([]);
    expect(tasks.listArtifactsByTask(task.id)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'diff', runId: 'run-parent' })]));
    await test({ task, ops, tasks, tx, approval, forwarded, commands,
      decide: (decision, expectedPayloadDigest, note) => fetch(`${base}/${encodeURIComponent(approval.id)}/resolve`, {
        method: 'POST', headers, body: JSON.stringify({ decision, expectedPayloadDigest, note }),
      }),
    });
    expect(await readFile(join(source, 'version.txt'), 'utf8')).toBe('Original project version.');
  } finally {
    engine.mockRestore();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    await rm(area, { recursive: true, force: true });
  }
}

describe('EX-08 project command approval', () => {
  it.each([['right-to-left override', '\u202e'], ['Arabic letter mark', '\u061c']])(
    'rejects a command preview containing %s before launch', async (_name, control) => {
    await withCommandApproval(async () => { throw new Error('Invalid preview created an approval.'); }, `left${control}right`);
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
