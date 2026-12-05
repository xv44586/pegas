import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@pegas/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { routingClarificationKey } from '../server/src/api/routes-v3-clarification.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { saveUploadedAttachment } from '../server/src/api/upload-and-telegram.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { telegramAccount } from '../server/src/channels/telegram/account.js';
import { telegramLegacyAccountKey } from '../server/src/channels/telegram/bot.js';
import { routeTelegramUpdate } from '../server/src/channels/telegram/routing.js';
import { prepareTelegramWorkerNotice } from '../server/src/channels/telegram/worker-clarification-notice.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { getProgressFilePath } from '../server/src/domain/progress-checkpoint.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { parkedRunProgress } from '../server/src/executor/run-approval.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { readWorkerClarification, parkWorkerClarification, workerQuestionKey } from '../server/src/executor/worker-clarification.js';
import { recoverWorkspaceEditRuns } from '../server/src/executor/workspace-approval.js';
import { claimDurableRun, dispatchQueuedResume, resumePayloadKey, runInputKey } from '../server/src/scheduler/approval-resume.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const issue = { question: '输出 CSV 还是 JSON？', reason: '两种格式会影响交付方式。' };
const response = { text: '输出 JSON。', clientMessageId: 'answer-a' };
const answerPath = (id: string) => `/v1/messages/worker-clarifications/${encodeURIComponent(id)}/resolve`;
const botToken = 'fixture-token';
const owner = 42;
const ownerAccount = telegramAccount(botToken, owner);

async function withFixture(test: (data: ReturnType<typeof fixture> & { api: ReturnType<typeof createClient> }) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-rt10-'));
  const data = fixture(home);
  try {
    await new Promise<void>((resolve) => data.server.listen(0, '127.0.0.1', resolve));
    data.config.port = (data.server.address() as AddressInfo).port;
    await data.bridge.start();
    await test({ ...data, api: createClient(data.config, data.ingress) });
  } finally {
    await data.bridge.close();
    await new Promise<void>((resolve) => data.server.close(() => resolve()));
    data.tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function createClient(config: ReturnType<typeof loadConfig>, ingress: string) {
  return (path: string, body?: unknown, telegram?: boolean) => fetch(`http://127.0.0.1:${config.port}${path}`, {
    headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json',
      ...(telegram ? { 'x-pegas-telegram-ingress': ingress } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(3000),
  });
}

function fixture(home: string) {
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(config.dbPath);
  const ops = new OpsRepository(tx);
  const settings = new SettingsService(ops, {});
  settings.updateTelegram({ enabled: true, allowedUserId: String(owner), botToken });
  ops.setKv(telegramLegacyAccountKey, ownerAccount);
  const alwaysOn = new AlwaysOnRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const projects = new ProjectRepository(tx);
  const sse = new SseHub();
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, new MemoryRepository(tx), tasks);
  const executors = new ExecutorRegistry();
  const runner = new RunManager(config, projects, tasks, ops, executors, sse, undefined, undefined, undefined, undefined, undefined, undefined, alwaysOn, undefined, bridge);
  const started = vi.spyOn(runner, 'startRun').mockResolvedValue(undefined);
  const ingress = randomUUID();
  const { server } = createApiServer({ config, tx, tasks, projects, ops, settings, alwaysOn, sse, executors, runManager: runner, telegramIngressToken: ingress });
  const attachment = (filename: string) => saveUploadedAttachment(config.inboxFilesDir, {
    filename, mimeType: 'text/plain', base64: Buffer.from('fixture').toString('base64'),
  });
  const seed = (letter: string, telegramOrigin = false) => {
    const now = new Date().toISOString();
    const taskId = `task-clarification-${letter}`;
    const runId = `run-clarification-${letter}`;
    const task: Task = { id: taskId, title: `事项 ${letter}`, intent: '整理表格', clarifiedGoal: '整理数据后导出',
      projectId: null, workspaceMode: { kind: 'none' }, status: 'queued', activeRunId: runId, executorId: 'pi',
      mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now };
    tasks.insertTask(task);
    tasks.writeAheadQueuedRun(task, runId);
    expect(tasks.claimQueuedRun(taskId, runId)).toBe(true);
    const file = attachment(`original-${letter}.txt`);
    const original = `ev-original-${letter}`;
    tasks.insertTimelineEvent({ id: original, taskId, runId, sourceChannel: telegramOrigin ? 'telegram' : 'web',
      externalMessageId: telegramOrigin ? `tg:${owner}:${ownerAccount}:21` : null, kind: 'user_message',
      content: '请整理这个文件', steerConsumedByRunId: null, metadata: { taskOrigin: true, attachments: [file] }, createdAt: now });
    ops.setKv(runInputKey(runId), { attachments: [file] });
    ops.appendAudit({ taskId, runId, entryType: 'tool_call', summary: '已核对原始行数', detail: {} });
    const stop = vi.fn((failure?: string) => { if (failure) bridge.revokeCapability(runId); });
    const cap = bridge.issueCapability(runId, null, taskId, { requireLiveRun: true, askClarification: (input) =>
      parkWorkerClarification({ tasks, projects, ops, alwaysOn, sse, artifactsDir: config.artifactsDir }, taskId, runId, input, stop) });
    return { taskId, runId, original, file, stop, id: workerQuestionKey(runId), secret: JSON.parse(readFileSync(cap, 'utf8')).secret as string };
  };
  return { config, tx, ops, settings, alwaysOn, tasks, sse, bridge, executors, runner, server, ingress, started, attachment, seed };
}

function bridgeRequest(socketPath: string, secret: string, path: string, body: unknown) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const requestBody = JSON.stringify(body);
    const req = request({ socketPath, path, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(requestBody), 'x-pegas-cap': secret } }, (res) => {
      let output = '';
      res.setEncoding('utf8').on('data', (part: string) => { output += part; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(output) }));
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('Bridge timeout')));
    req.end(requestBody);
  });
}

const ask = (config: ReturnType<typeof loadConfig>, { secret }: { secret: string }) =>
  bridgeRequest(config.bridgeSocketPath, secret, '/bridge/ask-clarification', issue);

describe('RT-10 Worker clarification', () => {
  it('parks two Worker questions without conflating them with a routing question', async () => {
    await withFixture(async ({ api, config, tasks, alwaysOn, seed, started }) => {
      const a = seed('A');
      const b = seed('B');
      expect(await ask(config, a)).toMatchObject({ status: 200, body: { parked: true } });
      expect(await ask(config, b)).toMatchObject({ status: 200, body: { parked: true } });
      expect(a.stop).toHaveBeenCalledTimes(1);
      const routed = await (await api('/v1/messages', { text: '基于刚刚那个再处理一下', clientMessageId: 'unbound-chat' })).json();
      expect(routed.clarificationId).toBeTruthy();
      expect((await api(answerPath(routed.clarificationId), response)).status).toBe(404);
      const waiting = await (await api('/v1/messages', { text: '/waiting', clientMessageId: 'waiting-list' })).json();
      expect(waiting.reply).toContain('待答复（2）');
      expect(await bridgeRequest(config.bridgeSocketPath, a.secret, '/bridge/search-tasks', {})).toMatchObject({ status: 409 });
      expect((await api('/v1/messages', { taskId: a.taskId, text: '直接继续', expectedRunId: a.runId })).status).toBe(409);
      expect((await api(`/v1/tasks/${a.taskId}/reopen`, {})).status).toBe(409);
      expect(readWorkerClarification(tasks.getTimelineEventById(a.id))).toMatchObject({ originEventId: a.original });
      const answer = await api(answerPath(a.id), response);
      expect(answer.status).toBe(200);
      const receipt = await answer.json();
      expect(await (await api(answerPath(a.id), response)).json()).toMatchObject({ resumedRunId: receipt.resumedRunId, originEventId: receipt.originEventId });
      expect((await api(answerPath(a.id), { ...response, text: '输出 CSV。' })).status).toBe(409);
      expect((await api(answerPath(b.id), response)).status).toBe(409);
      expect(tasks.getTask(b.taskId)).toMatchObject({ status: 'clarifying', activeRunId: b.runId });
      expect(tasks.getRun(receipt.resumedRunId)).toMatchObject({ triggerKind: 'resume_child', parentRunId: a.runId, turnId: a.runId });
      expect(tasks.getTimelineEventById(receipt.originEventId)).toMatchObject({ runId: receipt.resumedRunId, content: response.text });
      expect(alwaysOn.listPendingOutbox().some((outbox) => outbox.dedupeKey === a.id)).toBe(false);
      expect(started).toHaveBeenCalledTimes(1);
    });
  });

  it('accepts only the registered original private Telegram notice and keeps its binding after answer', async () => {
    await withFixture(async ({ api, config, tasks, ops, alwaysOn, ingress, seed, started }) => {
      const a = seed('A');
      await ask(config, a);
      const notice = alwaysOn.listPendingOutbox().find((outbox) => outbox.timelineEventId === a.id)!;
      expect(alwaysOn.markOutboxSent(notice.id, 'tg:42:99')).toBe(true);
      const raw = { ...response, sourceChannel: 'telegram', telegramChatId: '43', replyToExternalMessageId: 'tg:42:99' };
      expect((await api(answerPath(a.id), raw)).status).toBe(403);
      expect((await api(answerPath(a.id), raw, true)).status).toBe(404);
      const replies: string[] = [];
      const telegram = (id: number, text: string, repliedTo: number) =>
        routeTelegramUpdate({ config, tasks, ops, alwaysOn, ingressToken: ingress }, { async sendText(reply) { replies.push(reply); return 100 + replies.length; } }, {
          update_id: id, message: { message_id: id, chat: { id: 42, type: 'private' }, from: { id: 42 }, text, reply_to_message: { message_id: repliedTo } },
        });
      await telegram(1, '确认', 99);
      await telegram(2, '换成 CSV', 99);
      expect(replies).toEqual(['已收到答复，Pegas 将继续这件事项。', '这项澄清已处理或已失效，请查看事项当前状态。']);
      expect(started).toHaveBeenCalledTimes(1);
      expect(tasks.findTimelineEventByExternalMessage('telegram', 'tg:42:1')?.taskId).toBe(a.taskId);
    });
  });

  it('replays an undelivered Team-prefixed answer previously accepted on its Telegram card', async () => {
    await withFixture(async ({ api, config, tasks, tx, ops, alwaysOn, ingress, seed, started }) => {
      const question = seed('old-team-answer');
      await ask(config, question);
      const notice = alwaysOn.listPendingOutbox().find(row => row.timelineEventId === question.id)!;
      const replyToExternalMessageId = `tg:${owner}:${ownerAccount}:99`;
      expect(alwaysOn.markOutboxSent(notice.id, replyToExternalMessageId)).toBe(true);
      const clientMessageId = `tg:${owner}:${ownerAccount}:101`;
      const answer = { ...response, clientMessageId, replyToExternalMessageId, attachments: [],
        sourceChannel: 'telegram', telegramChatId: String(owner) };
      const initial = await api(answerPath(question.id), answer, true);
      expect(initial.status).toBe(200);
      const accepted = await initial.json() as { resumedRunId: string; originEventId: string };

      const text = '/team 输出 JSON。';
      const previous = routingClarificationKey(`telegram:${owner}`, clientMessageId, {
        workerClarificationId: question.id, text, attachments: [],
      })!;
      const state = readWorkerClarification(tasks.getTimelineEventById(question.id))!;
      ops.setKv(previous.key, { fingerprint: previous.fingerprint });
      tasks.updateTimelineEventMetadata(question.id, { workerClarification: {
        reason: state.reason, originEventId: state.originEventId, projectId: state.projectId, workspaceDigest: state.workspaceDigest,
        resolution: { ...state.resolution!, fingerprint: previous.fingerprint },
      } });
      tx.db.prepare('UPDATE timeline_events SET content = ? WHERE id = ?').run(text, accepted.originEventId);

      const replay = await api(answerPath(question.id), { ...answer, text }, true);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject(accepted);
      const replies: string[] = [];
      const telegram = (id: number) => routeTelegramUpdate({ config, tasks, ops, alwaysOn, ingressToken: ingress,
        telegramOwnerId: owner, isCurrentTelegram: () => true }, {
        account: ownerAccount, async sendText(reply) { replies.push(reply); return 200 + replies.length; },
      }, { update_id: id, message: {
        message_id: id, text, chat: { id: owner, type: 'private' }, from: { id: owner },
        reply_to_message: { message_id: 99 },
      } });
      await telegram(101);
      await telegram(101);
      await telegram(102);
      expect(replies).toEqual(['已收到答复，Pegas 将继续这件事项。', expect.stringContaining('团队模式已下线')]);
      expect(started).toHaveBeenCalledOnce();
      expect(tasks.listRunsByTask(question.taskId)).toHaveLength(2);
      expect(ops.getKv(previous.key)).toEqual({ fingerprint: previous.fingerprint });
    });
  });

  it('recovers the original Telegram notice when only a retry has a local message ID', async () => {
    await withFixture(async ({ config, tasks, ops, settings, alwaysOn, api, ingress, seed, started }) => {
      const a = seed('A');
      const b = seed('B');
      await ask(config, a);
      await ask(config, b);
      const notice = alwaysOn.listPendingOutbox().find(row => row.timelineEventId === a.id)!;
      const text = prepareTelegramWorkerNotice(ops, tasks, notice, ownerAccount, String(owner))!;
      expect(text).toMatch(/澄清回执 out-[a-f0-9]{8}\.[-\w]+$/u);
      expect(prepareTelegramWorkerNotice(ops, tasks, notice, ownerAccount, String(owner))).toBe(text);
      expect(alwaysOn.markOutboxSent(notice.id, `tg:${owner}:${ownerAccount}:310`)).toBe(true);
      expect(alwaysOn.findWorkerClarificationNotification(`tg:${owner}:${ownerAccount}:309`)).toBeNull();
      const replies: string[] = [];
      const insert = (messageId: number, isBot: boolean, originalText: string) =>
        routeTelegramUpdate({ config, tasks, ops, alwaysOn, ingressToken: ingress, telegramOwnerId: owner }, {
          account: ownerAccount, async sendText(reply) { replies.push(reply); return 100 + replies.length; },
        }, {
          update_id: messageId, message: { message_id: messageId, text: '请使用 JSON。', chat: { id: owner, type: 'private' },
            from: { id: owner }, reply_to_message: { message_id: 309, text: originalText, chat: { id: owner },
              from: { id: owner + 100, is_bot: isBot } } },
        });
      await insert(1, false, text);
      await insert(2, true, text + 'x');
      await insert(5, true, '替换过的原问题\n' + text.split('\n').slice(-2).join('\n'));
      expect(replies).toEqual(Array(3).fill('无法核对这条澄清通知。请在桌面打开原事项答复。'));
      expect(started).not.toHaveBeenCalled();
      settings.updateTelegram({ allowedUserId: String(owner + 1) });
      const stale = await api(answerPath(a.id), { text: '改用 CSV', clientMessageId: `tg:${owner}:${ownerAccount}:3`,
        replyToExternalMessageId: `tg:${owner}:${ownerAccount}:310`, sourceChannel: 'telegram', telegramChatId: String(owner) }, true);
      expect(stale.status).toBe(404);
      settings.updateTelegram({ allowedUserId: String(owner) });
      await insert(3, true, text);
      await insert(3, true, text);
      await insert(4, true, text);
      expect(replies.slice(3)).toEqual(['已收到答复，Pegas 将继续这件事项。', '这项澄清已处理或已失效，请查看事项当前状态。']);
      expect(started).toHaveBeenCalledOnce();
      expect(tasks.listRunsByTask(a.taskId)).toHaveLength(2);
      expect(tasks.listRunsByTask(b.taskId)).toHaveLength(1);
      expect(tasks.findTimelineEventByExternalMessage('telegram', `tg:${owner}:${ownerAccount}:3`)?.taskId).toBe(a.taskId);
      expect(tasks.getTask(b.taskId)).toMatchObject({ status: 'clarifying', activeRunId: b.runId });
    });
  });

  it('keeps app and new private waiting views scoped when switching Telegram accounts before delivery', async () => {
    await withFixture(async ({ config, api, tasks, ops, alwaysOn, settings, seed }) => {
      const a = seed('A', true);
      await ask(config, a);
      const notice = alwaysOn.listPendingOutbox().find(row => row.timelineEventId === a.id)!;
      const newOwner = owner + 1;
      const replacement = telegramAccount(botToken, newOwner);
      settings.updateTelegram({ allowedUserId: String(newOwner) });
      expect(prepareTelegramWorkerNotice(ops, tasks, notice, replacement, String(newOwner))).toBeUndefined();
      const replacementView = await api('/v1/messages', { text: '/waiting', sourceChannel: 'telegram',
        telegramChatId: String(newOwner), externalMessageId: `tg:${newOwner}:${replacement}:310` }, true);
      expect(replacementView.status).toBe(200);
      expect((await replacementView.json()).reply).not.toContain(issue.question);
      expect((await (await api('/v1/messages', { text: '/waiting' })).json()).reply).toContain(issue.question);
      settings.updateTelegram({ allowedUserId: String(owner) });
      expect(prepareTelegramWorkerNotice(ops, tasks, notice, ownerAccount, String(owner))).toContain(issue.question);
      const originalView = await api('/v1/messages', { text: '/waiting', sourceChannel: 'telegram',
        telegramChatId: String(owner), externalMessageId: `tg:${owner}:${ownerAccount}:310` }, true);
      expect(originalView.status).toBe(200);
      expect((await originalView.json()).reply).toContain(issue.question);
    });
  });

  it('pins the active question in task detail and rolls back a failed answer before retry', async () => {
    await withFixture(async ({ api, config, tasks, ops, seed, started }) => {
      const a = seed('A');
      await ask(config, a);
      for (let index = 0; index < 102; index += 1) {
        tasks.insertTimelineEvent({ id: `ev-newer-${index}`, taskId: a.taskId, runId: a.runId,
          sourceChannel: 'web', externalMessageId: null, kind: 'assistant_reply', content: '已回读状态',
          steerConsumedByRunId: null, metadata: {}, createdAt: new Date(Date.now() + 1000 + index).toISOString() });
      }
      const snapshot = await (await api(`/v1/tasks/${a.taskId}`)).json();
      expect(snapshot.events.some((event: { id: string }) => event.id === a.id)).toBe(false);
      expect(snapshot.pendingWorkerQuestion).toMatchObject({ id: a.id, runId: a.runId });
      vi.spyOn(tasks, 'insertTimelineEvent').mockReturnValueOnce(false);
      expect((await api(answerPath(a.id), response)).status).toBe(409);
      expect(tasks.listRunsByTask(a.taskId)).toHaveLength(1);
      expect(tasks.getTask(a.taskId)?.status).toBe('clarifying');
      expect(readWorkerClarification(tasks.getTimelineEventById(a.id))?.resolution).toBeUndefined();
      expect(ops.listPendingApprovals()).toHaveLength(0);
      expect(started).not.toHaveBeenCalled();
      expect((await api(answerPath(a.id), response)).status).toBe(200);
      expect(started).toHaveBeenCalledTimes(1);
    });
  });

  it('uses the same SQLite decision across competing Web and Telegram replies', async () => {
    await withFixture(async ({ api, config, tasks, alwaysOn, seed, started }) => {
      const a = seed('A');
      await ask(config, a);
      const notice = alwaysOn.listPendingOutbox().find((entry) => entry.timelineEventId === a.id)!;
      alwaysOn.markOutboxSent(notice.id, 'tg:42:99');
      const telegram = { text: '输出 CSV。', clientMessageId: 'tg:42:1', sourceChannel: 'telegram',
        telegramChatId: '42', replyToExternalMessageId: 'tg:42:99' };
      const results = await Promise.all([api(answerPath(a.id), response), api(answerPath(a.id), telegram, true)]);
      expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
      expect(tasks.listRunsByTask(a.taskId)).toHaveLength(2);
      expect(started).toHaveBeenCalledTimes(1);
      const actual = readWorkerClarification(tasks.getTimelineEventById(a.id))?.resolution?.account;
      expect(actual).toBe(results[0]!.ok ? 'web' : 'telegram:42');
    });
  });

  it('commits exactly one winner when a card reply races a card-bound cancellation', async () => {
    await withFixture(async ({ api, config, tasks, alwaysOn, seed, started }) => {
      const a = seed('A');
      await ask(config, a);
      const outcomes = await Promise.all([api(answerPath(a.id), response), api(`/v1/tasks/${a.taskId}/cancel`, { clarificationRunId: a.runId })]);
      expect(outcomes.map(({ status }) => status).sort()).toEqual([200, 409]);
      expect(alwaysOn.listPendingOutbox().some((outbox) => outbox.dedupeKey === a.id)).toBe(false);
      if (outcomes[0]!.ok) {
        expect(started).toHaveBeenCalledTimes(1);
        expect(tasks.getTask(a.taskId)?.status).toBe('queued');
      } else {
        expect(started).not.toHaveBeenCalled();
        expect(tasks.getTask(a.taskId)?.status).toBe('cancelled');
      }
    });
  });

  it('restores the same queued Run, SQLite checkpoint, goal and attachment references', async () => {
    await withFixture(async ({ api, config, tasks, ops, seed, tx, attachment }) => {
      const a = seed('A');
      const file = attachment('answer.txt');
      await ask(config, a);
      rmSync(getProgressFilePath(config.artifactsDir, a.taskId));
      expect(parkedRunProgress(tasks, a.taskId, a.runId)).toContain('已核对原始行数');
      const { resumedRunId } = await (await api(answerPath(a.id), { ...response, attachments: [file] })).json();
      expect(claimDurableRun(ops, tasks, a.taskId, resumedRunId, 'resume_child')).toBe(true);
      expect(ops.getKv(resumePayloadKey(resumedRunId))).toMatchObject({ kind: 'worker_clarification' });
      recoverWorkspaceEditRuns(tx, ops, tasks);
      expect(tasks.getRun(resumedRunId)?.status).toBe('queued');
      expect(ops.getKv(runInputKey(resumedRunId))).toMatchObject({
        clarifications: [{ question: issue.question, answer: response.text }], attachments: [{ id: a.file.id }, { id: file.id }],
      });
      const startRun = vi.fn(async () => {});
      await dispatchQueuedResume({ config, tasks, ops, runManager: { startRun } }, tasks.getRun(resumedRunId)!);
      expect(startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clarifiedGoal: '整理数据后导出' }), resumedRunId, expect.any(String),
        [expect.objectContaining({ id: a.file.id }), expect.objectContaining({ id: file.id })], 'human',
        expect.objectContaining({ resumeFromRunId: a.runId, durableQueue: true, grantedDirs: undefined }));
    });
  });

  it('stops the live Worker despite SQLite failures during parking, capability cleanup and failure recording', async () => {
    await withFixture(async ({ config, tasks, ops, runner, started, executors, seed }) => {
      const a = seed('A');
      const runId = 'run-live-db-failure';
      let finish!: () => void;
      const stopped = new Promise<void>((resolve) => { finish = resolve; });
      const cancel = vi.fn(async () => { finish(); });
      let capability = '';
      executors.register({
        id: 'pi', async healthCheck() { return { ok: true }; },
        async startRun(request) {
          capability = request.capabilityFilePath;
          return { pgid: process.pid, async *events() { await stopped; }, resolveApproval: async () => {}, steer: async () => {}, cancel };
        },
      });
      started.mockRestore();
      await runner.startRun(tasks.getTask(a.taskId)!, runId);
      expect(capability).not.toBe('');
      const secret = JSON.parse(readFileSync(capability, 'utf8')).secret as string;
      const writeError = new Error('persistent SQLite write failure');
      const readTask = vi.spyOn(tasks, 'getTask');
      vi.spyOn(ops, 'appendAudit').mockImplementation(() => {
        readTask.mockImplementationOnce(() => { throw new Error('SQLite read failed during revoke'); });
        throw writeError;
      });
      const recordFailure = vi.spyOn(tasks, 'markRunFailed').mockImplementation(() => { throw writeError; });
      expect((await ask(config, { secret })).status).toBe(500);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
      expect(cancel.mock.invocationCallOrder[0]!).toBeLessThan(recordFailure.mock.invocationCallOrder[0]!);
      expect((await bridgeRequest(config.bridgeSocketPath, secret, '/bridge/search-tasks', {})).status).toBe(401);
      expect(tasks.getTimelineEventById(workerQuestionKey(runId))).toBeNull();
    });
  });

  it('rolls back a failed SQLite park and stops old tools, while a failed projection preserves the question', async () => {
    await withFixture(async ({ config, tasks, ops, alwaysOn, seed }) => {
      const a = seed('A');
      vi.spyOn(ops, 'appendAudit').mockImplementationOnce(() => { throw new Error('injected audit write failure'); });
      expect((await ask(config, a)).status).toBe(500);
      expect(a.stop).toHaveBeenCalledWith(expect.stringContaining('无法保存'));
      expect(tasks.getTask(a.taskId)?.status).toBe('running');
      expect(tasks.getTimelineEventById(a.id)).toBeNull();
      expect(alwaysOn.listPendingOutbox().some((outbox) => outbox.dedupeKey === a.id)).toBe(false);
      expect((await bridgeRequest(config.bridgeSocketPath, a.secret, '/bridge/search-tasks', {})).status).toBe(401);
      const b = seed('B');
      writeFileSync(join(config.artifactsDir, b.taskId), 'block progress');
      expect((await ask(config, b)).status).toBe(200);
      expect(tasks.getTask(b.taskId)?.status).toBe('clarifying');
      expect(parkedRunProgress(tasks, b.taskId, b.runId)).toContain(issue.question);
    });
  });
});
