import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '@pegas/contracts';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { saveUploadedAttachment } from '../server/src/api/upload-and-telegram.js';
import { WorkspaceToolSession } from '../server/src/bridge/workspace-tools.js';
import { routeTelegramUpdate } from '../server/src/channels/telegram/routing.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { noteWorkspaceStopped, prepareRunWorkspace } from '../server/src/executor/run-workspace.js';
import { applyWorkspaceEditTicket, bindWorkspaceEditTicket, parkWorkspaceEdit, recoverWorkspaceEditRuns, workspaceEditTicketKey } from '../server/src/executor/workspace-approval.js';
import { claimDurableRun, dispatchQueuedResume, queueParkedResume, resumePayloadKey, runInputKey } from '../server/src/scheduler/approval-resume.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const parentId = 'run-parked';
const taskId = 'task-test';
const instruction = '别改文件了，只给我摘要。';
const approvalPath = (id: string) => `/v1/approvals/${encodeURIComponent(id)}/resolve`;
const redirectPath = (id: string) => `/v1/messages/approval-redirects/${encodeURIComponent(id)}/resolve`;

function createFixture(home: string) {
  const config = loadConfig({ PEGAS_HOME: join(home, 'data'), PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const projects = new ProjectRepository(tx);
  const sse = new SseHub();
  const alwaysOn = new AlwaysOnRepository(tx);
  const executors = new ExecutorRegistry();
  const runManager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config, executors },
    control: { sse },
  });
  const started = vi.spyOn(runManager, 'startRun').mockResolvedValue(undefined);
  const telegramIngressToken = randomUUID();
  const { server } = createApiServer({ config, tx, tasks, projects, ops, sse, alwaysOn, executors, runManager, telegramIngressToken });
  const now = new Date().toISOString();
  const task: Task = { id: taskId, title: '检查本地文件', projectId: null, intent: '查看文件', clarifiedGoal: null,
    workspaceMode: { kind: 'none' }, status: 'queued', activeRunId: parentId, executorId: 'pi', mergedAt: null,
    reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now };
  tasks.insertTask(task);
  tasks.writeAheadQueuedRun(task, parentId);
  tasks.claimQueuedRun(taskId, parentId);
  const attachment = (filename: string) => saveUploadedAttachment(config.inboxFilesDir, {
    filename, mimeType: 'text/plain', base64: Buffer.from('attachment fixture').toString('base64'),
  });
  const initialAsset = attachment('parent.txt');
  tasks.insertTimelineEvent({ id: 'ev-parent', taskId, runId: parentId, kind: 'user_message', sourceChannel: 'web', externalMessageId: null,
    content: '检查原附件', steerConsumedByRunId: null, createdAt: now, metadata: { attachments: [initialAsset] } });
  const park = (runId: string) => {
    parkWorkspaceEdit({ tasks, ops, sse, alwaysOn, artifactsDir: config.artifactsDir }, tasks.getTask(taskId)!, runId, {
      args: { path: 'fixture.txt', version: 'a'.repeat(64), oldText: 'before', newText: 'after' }, target: '/workspace/fixture.txt',
      fileIdentity: '1:2', directoryIdentity: '3:4',
    }, () => undefined);
    return ops.listPendingApprovals().find((approval) => approval.runId === runId)!.id;
  };
  const approvalId = park(parentId);
  return { home, config, tx, tasks, ops, projects, sse, server, alwaysOn, started, telegramIngressToken, initialAsset, attachment, park, approvalId };
}

type Api = (path: string, payload?: object, telegram?: boolean) => Promise<Response>;
async function withFixture(run: (data: ReturnType<typeof createFixture> & { api: Api; telegram: (id: number, text: string, replyTo?: number, chat?: number) => Promise<void>; replies: string[] }) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-v3-redirect-'));
  const data = createFixture(home);
  const { config, server, tx, tasks, ops, alwaysOn, telegramIngressToken } = data;
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    config.port = (server.address() as AddressInfo).port;
    const api: Api = (path, payload, telegram) => fetch(`http://127.0.0.1:${config.port}${path}`, {
      headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json',
        ...(telegram ? { 'x-pegas-telegram-ingress': telegramIngressToken } : {}) },
      ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(2500),
    });
    const replies: string[] = [];
    const telegram = (id: number, text: string, replyTo?: number, chat = 42) => routeTelegramUpdate({ config, tasks, ops, alwaysOn, ingressToken: telegramIngressToken },
      { async sendText(reply) { replies.push(reply); return 100 + replies.length; } }, { update_id: id, message: {
        message_id: id, chat: { id: chat, type: 'private' }, from: { id: chat }, text,
        reply_to_message: replyTo === undefined ? undefined : { message_id: replyTo },
      } });
    await run({ ...data, api, replies, telegram });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}

async function propose(api: Api, text: string = instruction, attachments: Array<{ id: string }> = []) {
  const payload = { taskId, expectedRunId: parentId, text, clientMessageId: 'draft-redirect', attachments };
  const response = await api('/v1/messages', payload);
  expect(response.status).toBe(200);
  return { payload, receipt: await response.json() };
}

async function pendingDigest(api: Api): Promise<string> {
  const { approvals } = await (await api('/v1/approvals')).json();
  return approvals[0].payloadDigest;
}

describe('V3 approval redirect', () => {
  it('stages one proposal, keeps the current approval pending, and resumes exactly once with both attachments', async () => {
    await withFixture(async ({ api, tasks, ops, approvalId, attachment, initialAsset, started }) => {
      const stake = await api('/v1/messages', { taskId, expectedRunId: parentId, text: '做到哪了？' });
      expect(await stake.json()).toMatchObject({ continued: false });
      const nextAsset = attachment('redirect.txt');
      const { receipt, payload } = await propose(api, instruction, [nextAsset]);
      expect(await (await api('/v1/messages', payload)).json()).toEqual(receipt);
      expect(receipt).toMatchObject({ continued: false, task: { id: taskId, status: 'waiting_approval', activeRunId: parentId } });
      expect(ops.getApproval(approvalId)?.status).toBe('pending');
      expect(started).not.toHaveBeenCalled();
      const digest = await pendingDigest(api);
      const editPath = `/v1/messages/${receipt.originEventId}/edit`;
      const originText = tasks.getTimelineEventById(receipt.originEventId)?.content;
      expect((await api(editPath, { text: 'Rewrite the stored decision' })).status).toBe(404);
      expect(tasks.getTimelineEventById(receipt.originEventId)?.content).toBe(originText);
      const endpoint = redirectPath(receipt.approvalRedirectId);
      expect((await api(endpoint, { instruction: 'Injected continuation' })).status).toBe(400);
      const first = await api(endpoint, {});
      expect(first.status).toBe(200);
      expect(tasks.getTimelineEventById(receipt.approvalRedirectId)?.metadata.approvalRedirect).toMatchObject({ instruction: expect.stringContaining(instruction) });
      const { resumedRunId } = await first.json();
      expect(ops.getKv(runInputKey(resumedRunId))).toMatchObject({ redirectedGoal: expect.stringContaining(instruction) });
      expect(await (await api(endpoint, {})).json()).toMatchObject({ resumedRunId });
      expect((await api(editPath, { text: 'Rewrite the confirmed decision' })).status).toBe(404);
      expect(tasks.getTimelineEventById(receipt.originEventId)?.content).toBe(originText);
      expect(tasks.listRunsByTask(taskId)).toHaveLength(2);
      expect(tasks.getRun(resumedRunId)).toMatchObject({ parentRunId: parentId, turnId: parentId, triggerKind: 'resume_child' });
      expect(ops.getApproval(approvalId)?.status).toBe('expired');
      expect(ops.getKv(workspaceEditTicketKey(resumedRunId))).toBeNull();
      expect(started).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: taskId }), resumedRunId,
        expect.stringContaining('已放弃'), expect.arrayContaining([expect.objectContaining({ id: nextAsset.id }), expect.objectContaining({ id: initialAsset.id })]),
        'human', expect.objectContaining({ resumeFromRunId: parentId, grantedDirs: undefined }));
      expect((await api(approvalPath(approvalId), { decision: 'approved', expectedPayloadDigest: digest })).status).toBe(409);
      expect(await (await api('/v1/messages', payload)).json()).toMatchObject({ continued: true, reply: '已放弃原审批并提交新指令。' });
    });
  });

  it('allows one winner when approval and redirect confirmation race', async () => {
    await withFixture(async ({ api, tasks, ops, approvalId, started }) => {
      const { receipt } = await propose(api);
      const digest = await pendingDigest(api);
      const responses = await Promise.all([api(approvalPath(approvalId), { decision: 'approved', expectedPayloadDigest: digest }),
        api(redirectPath(receipt.approvalRedirectId), {})]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(started).toHaveBeenCalledTimes(1);
      const child = tasks.getTask(taskId)!.activeRunId!;
      expect(tasks.listRunsByTask(taskId)).toHaveLength(2);
      const approved = responses[0]!.ok;
      expect(ops.getApproval(approvalId)?.status).toBe(approved ? 'approved' : 'expired');
      expect(Boolean(ops.getKv(workspaceEditTicketKey(child)))).toBe(approved);
    });
  });

  it('validates attachments before expiring the old approval', async () => {
    await withFixture(async ({ api, approvalId, tasks, ops, attachment }) => {
      const asset = attachment('will-disappear.txt');
      const { receipt } = await propose(api, instruction, [asset]);
      rmSync(asset.path);
      expect((await api(redirectPath(receipt.approvalRedirectId), {})).status).toBe(409);
      expect(tasks.getTask(taskId)).toMatchObject({ activeRunId: parentId, status: 'waiting_approval' });
      expect(ops.getApproval(approvalId)?.status).toBe('pending');
    });
  });

  it('requeues an interrupted unspawned redirect and dispatches the same Run from SQLite', async () => {
    await withFixture(async ({ api, config, tasks, tx, ops, initialAsset }) => {
      const { receipt } = await propose(api);
      const { resumedRunId } = await (await api(redirectPath(receipt.approvalRedirectId), {})).json();
      expect(claimDurableRun(ops, tasks, taskId, resumedRunId, 'resume_child')).toBe(true);
      expect(ops.getKv(resumePayloadKey(resumedRunId))).toMatchObject({ kind: 'approval_redirect' });
      recoverWorkspaceEditRuns(tx, ops, tasks);
      const startRun = vi.fn(async () => {});
      const queued = tasks.getRun(resumedRunId)!;
      expect(queued.status).toBe('queued');
      await dispatchQueuedResume({ config, tasks, ops, runManager: { startRun } }, queued);
      expect(startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ activeRunId: resumedRunId }), resumedRunId, expect.stringContaining('已放弃'),
        [expect.objectContaining({ id: initialAsset.id })], 'human', expect.objectContaining({ durableQueue: true, grantedDirs: undefined }));
    });
  });

  it('preserves the confirmed goal and actual attachments after a second approval and restart', async () => {
    await withFixture(async ({ api, config, tx, tasks, ops, park, attachment, initialAsset }) => {
      const extra = attachment('redirect.txt');
      const { receipt } = await propose(api, instruction, [extra]);
      const { resumedRunId: redirected } = await (await api(redirectPath(receipt.approvalRedirectId), {})).json();
      expect(claimDurableRun(ops, tasks, taskId, redirected, 'resume_child')).toBe(true);
      const second = park(redirected);
      const { resumedRunId: continued } = await (await api(approvalPath(second), { decision: 'rejected', note: '只读检查' })).json();
      expect(tasks.getRun(continued)?.parentRunId).toBe(redirected);
      expect(ops.getKv(runInputKey(continued))).toMatchObject({
        redirectedGoal: expect.stringContaining(instruction), attachments: [{ id: initialAsset.id }, { id: extra.id }],
      });
      expect(claimDurableRun(ops, tasks, taskId, continued, 'resume_child')).toBe(true);
      recoverWorkspaceEditRuns(tx, ops, tasks);
      const queued = tasks.getRun(continued)!;
      expect(queued.status).toBe('queued');
      const startRun = vi.fn(async () => {});
      await dispatchQueuedResume({ config, tasks, ops, runManager: { startRun } }, queued);
      expect(startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ activeRunId: continued }), continued,
        expect.stringContaining('只读检查'), [
          expect.objectContaining({ id: initialAsset.id, path: realpathSync(initialAsset.path) }),
          expect.objectContaining({ id: extra.id, path: realpathSync(extra.path) }),
        ],
        'human', expect.objectContaining({ resumeFromRunId: redirected, durableQueue: true }));
    });
  });

  it('respects the current Run input boundary when an independent prior round has a missing attachment', async () => {
    await withFixture(async ({ api, tx, tasks, ops, attachment, initialAsset }) => {
      const previous = 'run-earlier';
      const task = tasks.getTask(taskId)!;
      tasks.writeAheadQueuedRun(task, previous);
      tasks.updateTaskStatus(task.id, 'waiting_approval', parentId);
      const removed = attachment('earlier.txt');
      tasks.insertTimelineEvent({ id: 'ev-earlier', taskId, runId: previous, kind: 'user_message', sourceChannel: 'web', externalMessageId: null,
        content: 'Earlier round', steerConsumedByRunId: null, createdAt: task.createdAt, metadata: { attachments: [removed] } });
      tx.db.prepare("UPDATE runs SET parent_run_id = ?, trigger_kind = 'rework_child' WHERE id = ?").run(previous, parentId);
      ops.setKv(runInputKey(parentId), { attachments: [initialAsset] });
      rmSync(removed.path);
      const { receipt } = await propose(api);
      const response = await api(redirectPath(receipt.approvalRedirectId), {});
      expect(response.status).toBe(200);
      const { resumedRunId } = await response.json();
      expect(ops.getKv(runInputKey(resumedRunId))).toMatchObject({ attachments: [{ id: initialAsset.id }] });
    });
  });

  it('cannot gain newly registered or replaced roots while waiting for a continuation', async () => {
    await withFixture(async ({ home, config, tasks, ops, projects }) => {
      const root = realpathSync(home);
      const dir = (name: string) => { const path = join(root, name); mkdirSync(path); return path; };
      const primary = dir('project');
      const original = dir('assets');
      const added = dir('added');
      const now = new Date().toISOString();
      const project: Project = { id: 'project-dirs', name: '目录测试', description: '', defaultExecutor: 'pi', mergePolicy: 'manual',
        worktreeBootstrapCmd: null, allowedConnectionIds: [], archivedAt: null, createdAt: now, updatedAt: now,
        workspacePaths: [{ alias: 'main', path: primary, isPrimary: true }, { alias: 'assets', path: original, isPrimary: false }] };
      projects.upsert(project);
      const task: Task = { ...tasks.getTask(taskId)!, id: 'task-dirs', projectId: project.id, status: 'queued', activeRunId: 'run-dirs' };
      tasks.insertTask(task);
      tasks.writeAheadQueuedRun(task, 'run-dirs');
      expect(tasks.claimQueuedRun(task.id, 'run-dirs')).toBe(true);
      const workspaceDeps = { task, tasks, projects, ops, candidateRoot: config.worktreesDir, homeDir: config.homeDir };
      const first = await prepareRunWorkspace({ ...workspaceDeps, runId: 'run-dirs' });
      expect(first?.authorizeExternal?.('assets')).toBe(original);
      noteWorkspaceStopped(ops, 'run-dirs');
      const next = 'run-dirs-resumed';
      tasks.updateTaskStatus(task.id, 'queued', next);
      tasks.writeAheadQueuedRun(task, next, { parentRunId: 'run-dirs', triggerKind: 'resume_child' });
      projects.upsert({ ...project, workspacePaths: [...project.workspacePaths, { alias: 'added', path: added, isPrimary: false }] });
      expect(tasks.claimQueuedRun(task.id, next)).toBe(true);
      const continued = await prepareRunWorkspace({ ...workspaceDeps, runId: next, runOpts: { resumeFromRunId: 'run-dirs' } });
      expect(continued?.externalAliases).toEqual(['assets']);
      expect(continued?.authorizeExternal?.('assets')).toBe(original);
      expect(() => continued?.authorizeExternal?.('added')).toThrow('registered secondary directory');
      renameSync(original, join(root, 'assets-old'));
      mkdirSync(original);
      expect(() => continued?.authorizeExternal?.('assets')).toThrow('registered secondary directory');
      projects.upsert({ ...project, workspacePaths: [project.workspacePaths[0]!] });
      expect(() => continued?.authorizeExternal?.('assets')).toThrow('registered secondary directory');
    });
  });

  it('executes only the exact bound legacy edit without enabling secondary root tools for the resumed Worker', async () => {
    await withFixture(async ({ home, config, tasks, ops, projects, sse }) => {
      const root = realpathSync(home);
      const primary = join(root, 'project');
      const secondary = join(root, 'secondary');
      mkdirSync(primary);
      mkdirSync(secondary);
      const file = join(secondary, 'note.txt');
      writeFileSync(file, 'before\n');
      const now = new Date().toISOString();
      const project: Project = { id: 'legacy-project', name: 'Legacy project', description: '', defaultExecutor: 'pi',
        mergePolicy: 'manual', worktreeBootstrapCmd: null, allowedConnectionIds: [], archivedAt: null, createdAt: now, updatedAt: now,
        workspacePaths: [{ alias: 'primary', path: primary, isPrimary: true }, { alias: 'secondary', path: secondary, isPrimary: false }] };
      projects.upsert(project);
      const runId = 'run-legacy';
      const task: Task = { ...tasks.getTask(taskId)!, id: 'task-legacy', projectId: project.id, status: 'queued', activeRunId: runId };
      tasks.insertTask(task);
      tasks.writeAheadQueuedRun(task, runId);
      expect(tasks.claimQueuedRun(task.id, runId)).toBe(true);
      const deps = { task, tasks, projects, ops, candidateRoot: config.worktreesDir, homeDir: config.homeDir };
      const parkedWorkspace = await prepareRunWorkspace({ ...deps, runId });
      expect(parkedWorkspace?.authorizeExternal?.('secondary')).toBe(secondary);
      noteWorkspaceStopped(ops, runId);
      const workspaceKey = `run.workspace.${runId}`;
      const binding = ops.getKv<Record<string, unknown>>(workspaceKey)!;
      delete binding.externalDirectories;
      ops.setKv(workspaceKey, binding);
      const scope = { authorize: () => ({ root: primary, canEdit: true }), authorizeExternal: parkedWorkspace!.authorizeExternal, reserve() {} };
      const session = new WorkspaceToolSession({ ...scope, parkEdit(operation) {
        parkWorkspaceEdit({ tasks, ops, sse, artifactsDir: config.artifactsDir }, task, runId, operation, () => {});
      } });
      const read = session.run({ callId: 'read', tool: 'read_file', args: { path: 'note.txt', root: 'secondary' } });
      expect(read.ok).toBe(true);
      if (!read.ok) throw new Error('Fixture read failed');
      session.run({ callId: 'edit', tool: 'edit_file', args: {
        path: 'note.txt', root: 'secondary', version: (read.data as { version: string }).version, oldText: 'before', newText: 'after',
      } });
      const approval = ops.listPendingApprovals().find((entry) => entry.runId === runId)!;
      const resumed = ops.inTransaction(() => {
        const result = queueParkedResume({ tasks, ops }, task, tasks.getRun(runId)!, { kind: 'approval', resumeNote: '批准' });
        bindWorkspaceEditTicket(ops, task, approval, result.run.id);
        ops.resolveApproval(approval.id, 'approved', null, result.run.id);
        return result;
      });
      expect(claimDurableRun(ops, tasks, task.id, resumed.run.id, 'resume_child')).toBe(true);
      const workspace = await prepareRunWorkspace({ ...deps, runId: resumed.run.id, runOpts: { resumeFromRunId: runId } });
      expect(workspace?.externalAliases).toEqual([]);
      expect(() => workspace?.authorizeExternal?.('secondary')).toThrow('registered secondary directory');
      const resumedScope = { ...scope, authorizeExternal: workspace!.authorizeExternal };
      applyWorkspaceEditTicket(ops, tasks, task, resumed.run.id, resumedScope, workspace!.authorizeLegacyTicketRoot);
      expect(ops.getKv(workspaceEditTicketKey(resumed.run.id))).toMatchObject({ state: 'applied' });
      expect(readFileSync(file, 'utf8')).toBe('after\n');
      applyWorkspaceEditTicket(ops, tasks, task, resumed.run.id, resumedScope, workspace!.authorizeLegacyTicketRoot);
      expect(readFileSync(file, 'utf8')).toBe('after\n');
    });
  });

  it('directs the user to the active budget decision when replying to an older Telegram notice', async () => {
    await withFixture(async ({ telegram, replies, tasks, ops, alwaysOn, started }) => {
      tasks.updateTaskStatus(taskId, 'waiting_continue', parentId);
      const budget = alwaysOn.enqueueOutbox({
        kind: 'approval_request', taskId, runId: parentId, targetChannel: 'all', priority: 'urgent',
        dedupeKey: 'apr:budget:fixture', summaryText: '预算暂停', payload: { title: '预算', markdown: '', actions: [] },
      })!;
      expect(alwaysOn.markOutboxSent(budget.id, 'tg:42:99')).toBe(true);
      await telegram(1, '查看修改', 99);
      expect(replies.at(-1)).toContain('等待预算决定');
      await telegram(2, '批准', 99);
      expect(replies.at(-1)).toContain('等待预算决定');
      expect(started).not.toHaveBeenCalled();
      expect(tasks.getTask(taskId)?.status).toBe('waiting_continue');
      expect(ops.listPendingApprovals()).toHaveLength(1);
    });
  });

  it('binds private Telegram replies to the correct proposal and retires the old reviewed approval', async () => {
    await withFixture(async ({ api, telegram, replies, tasks, approvalId, alwaysOn, started }) => {
      const notice = alwaysOn.listPendingOutbox().find((entry) => entry.dedupeKey === `apr:${approvalId}`)!;
      expect(alwaysOn.markOutboxSent(notice.id, 'tg:42:99')).toBe(true);
      await telegram(1, '查看修改', 99);
      expect(replies.at(-1)).toContain('修改前');
      await telegram(2, instruction, 99);
      expect(replies.at(-1)).toContain('确认改方向');
      const reply = tasks.findTimelineEventByExternalMessage('telegram', 'tg:42:102')!;
      expect((await api(redirectPath(reply.id), {})).status).toBe(404);
      expect((await api(redirectPath(reply.id), { sourceChannel: 'telegram', telegramChatId: '43' }, true)).status).toBe(404);
      await telegram(3, '确认改方向', undefined);
      expect(replies.at(-1)).toContain('请回复改方向确认卡');
      await telegram(4, '确认改方向', 102);
      expect(replies.at(-1)).toContain('已放弃原审批');
      await telegram(5, '批准', 101);
      expect(replies.at(-1)).toContain('审批已经处理');
      await telegram(6, '替换为另外的旧说明', 99);
      expect(replies.at(-1)).toContain('已切换执行轮次');
      expect(started).toHaveBeenCalledTimes(1);
    });
  });

  it('allows a Telegram approval only from its explicitly requested review', async () => {
    await withFixture(async ({ api, telegram, replies, tasks, ops, approvalId, alwaysOn }) => {
      const notice = alwaysOn.listPendingOutbox().find((entry) => entry.dedupeKey === `apr:${approvalId}`)!;
      expect(alwaysOn.markOutboxSent(notice.id, 'tg:42:99')).toBe(true);
      const { receipt } = await propose(api);
      await telegram(1, '批准', 99);
      expect(replies.at(-1)).toContain('查看修改');
      expect(ops.getApproval(approvalId)?.status).toBe('pending');
      await telegram(2, '查看修改', 99);
      await telegram(3, '批准', 102);
      expect(replies.at(-1)).toContain('已批准');
      const childId = tasks.getTask(taskId)!.activeRunId!;
      expect(ops.getKv(workspaceEditTicketKey(childId))).toMatchObject({ approvalId, state: 'ready' });
      expect((await api(redirectPath(receipt.approvalRedirectId), {})).status).toBe(409);
    });
  });
});
