import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReminderScheduleKind, TaskSchema } from '../packages/contracts/src/index.js';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { routingClarificationKey } from '../server/src/api/routes-v3-clarification.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { bindTelegramTaskAccount, canNotifyTelegramTask, telegramAccount } from '../server/src/channels/telegram/account.js';
import { TelegramApprovalButtons } from '../server/src/channels/telegram/approval-buttons.js';
import { formatTelegramApproval, telegramApprovalReviewKey } from '../server/src/channels/telegram/approval-notice.js';
import { TelegramBotChannel, telegramLegacyAccountKey, type TelegramKeyboard, type TelegramUpdate } from '../server/src/channels/telegram/bot.js';
import { routeTelegramUpdate } from '../server/src/channels/telegram/routing.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { getApprovalLock } from '../server/src/domain/approval-lock.js';
import { draftSkill } from '../server/src/domain/skill-store.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { parkWorkspaceEdit } from '../server/src/executor/workspace-approval.js';
import { parkReminder, reminderTicketKey } from '../server/src/executor/reminder-approval.js';
import { parkWorkerClarification } from '../server/src/executor/worker-clarification.js';
import { runInputKey } from '../server/src/scheduler/approval-resume.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const owner = 103;
const runId = 'run-telegram-fixture';
const taskId = 'task-telegram-fixture';
const token = 'fixture-fixture-token';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aobkAAAAASUVORK5CYII=', 'base64');
const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};
const close = (server: Server) => new Promise<void>(resolve => {
  server.closeAllConnections();
  server.close(() => resolve());
});

function botApi() {
  const messages = new Map<number, { chat: number; text: string; buttons: TelegramKeyboard; previewDisabled: boolean }>();
  const responses = new Map<string, string>();
  const updates: TelegramUpdate[] = [];
  const edits: Array<{ messageId: number; buttons: TelegramKeyboard }> = [];
  let subscriptions: unknown;
  let count = 0;
  let sendAttempts = 0;
  let downloads = 0;
  let metadataReads = 0;
  let failEdits = false;
  let loseNextSend = false;
  let gateNextSend: (() => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    res.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/getUpdates')) {
      subscriptions = JSON.parse(url.searchParams.get('allowed_updates') ?? 'null');
      const offset = Number(url.searchParams.get('offset'));
      res.end(JSON.stringify({ ok: true, result: updates.filter(update => update.update_id >= offset) }));
      return;
    }
    if (url.pathname.endsWith('/photos/fixture.png')) {
      downloads++;
      res.writeHead(200, { 'content-type': 'image/png' }).end(png);
      return;
    }
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
    if (url.pathname.endsWith('/sendMessage')) {
      sendAttempts++;
      const gate = gateNextSend;
      gateNextSend = undefined;
      await gate?.();
      if (loseNextSend) {
        loseNextSend = false;
        res.destroy();
        return;
      }
      messages.set(++count, { chat: body.chat_id, text: body.text, buttons: body.reply_markup?.inline_keyboard ?? [],
        previewDisabled: body.link_preview_options?.is_disabled === true });
      res.end(JSON.stringify({ ok: true, result: { message_id: count } }));
    } else if (url.pathname.endsWith('/editMessageReplyMarkup')) {
      const current = messages.get(body.message_id);
      const buttons = body.reply_markup.inline_keyboard;
      edits.push({ messageId: body.message_id, buttons });
      if (failEdits) res.writeHead(503).end(JSON.stringify({ ok: false, description: 'test API unavailable' }));
      else if (!current || current.chat !== body.chat_id) {
        res.writeHead(400).end(JSON.stringify({ ok: false, description: 'Bad Request: message to edit not found' }));
      } else {
        current.buttons = buttons;
        res.end(JSON.stringify({ ok: true, result: { message_id: body.message_id } }));
      }
    } else if (url.pathname.endsWith('/getFile')) {
      metadataReads++;
      if (body.file_id === 'bad-path') res.end(JSON.stringify({ ok: true, result: { file_path: '../photos/fixture.png' } }));
      else res.end(JSON.stringify({ ok: true, result: { file_path: 'photos/fixture.png' } }));
    } else if (url.pathname.endsWith('/answerCallbackQuery')) {
      responses.set(body.callback_query_id, body.text);
      res.end(JSON.stringify({ ok: true, result: true }));
    } else res.writeHead(404).end(JSON.stringify({ ok: false }));
  });
  return { server, messages, responses, updates, edits, subscriptions: () => subscriptions,
    sendAttempts: () => sendAttempts,
    photoTraffic: () => ({ metadataReads, downloads }),
    loseSend: () => { loseNextSend = true; },
    failEditing: (fail: boolean) => { failEdits = fail; },
    holdSend: () => {
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      gateNextSend = () => { started.resolve(); return finish.promise; };
      return { started: started.promise, release: finish.resolve };
    },
  };
}

async function fixture(home: string) {
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1' });
  const ingressToken = randomUUID();
  const gateway = botApi();
  const mirror = 'http://127.0.0.1:' + await listen(gateway.server);
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const projects = new ProjectRepository(tx);
  const alwaysOn = new AlwaysOnRepository(tx);
  const settings = new SettingsService(ops);
  settings.updateTelegram({ enabled: true, botToken: token, allowedUserId: String(owner), apiBaseUrl: mirror });
  const now = new Date().toISOString();
  const task = TaskSchema.parse({ id: taskId, title: '核对文章', intent: '保存校验流程', clarifiedGoal: null, projectId: null,
    executorId: 'pi', status: 'queued', activeRunId: runId, workspaceMode: { kind: 'none' }, mergedAt: null,
    reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now });
  tasks.insertTask(task);
  tasks.writeAheadQueuedRun(task, runId);
  tasks.claimQueuedRun(task.id, runId);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  const runManager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config, executors },
    control: { sse },
  });
  const dispatch = vi.spyOn(runManager, 'startRun').mockResolvedValue(undefined);
  const { server } = createApiServer({ config, tx, tasks, projects, ops, settings, alwaysOn, sse, executors, runManager, telegramIngressToken: ingressToken });
  config.port = await listen(server);
  const makeBot = () => new TelegramBotChannel(token, owner, ops, config.inboxFilesDir, null, { apiBaseUrl: mirror, approvalCallbacks: true });
  const bot = makeBot();
  const makeButtons = () => new TelegramApprovalButtons({ config, tasks, ops, ingressToken, isAuthorized: () => {
    const current = settings.getTelegramStored();
    return current.enabled && current.notifyApproval && telegramAccount(current.botToken, Number(current.allowedUserId)) === bot.account;
  } }, bot, owner);
  let buttons = makeButtons();
  buttons.start();
  let updateId = 0;
  const send = (messageId: number, data: string, actorId = owner, chatId = owner, kind = 'private') => {
    const callback = { id: 'callback-' + ++updateId, from: { id: actorId }, data,
      message: { message_id: messageId, chat: { id: chatId, type: kind }, date: 1 } };
    gateway.updates.push({ update_id: updateId, callback_query: callback });
    return callback.id;
  };
  const reply = (messageId: number, to: number, text: string) => gateway.updates.push({
    update_id: ++updateId, message: { message_id: messageId, from: { id: owner }, chat: { id: owner, type: 'private' },
      text, reply_to_message: { message_id: to } },
  });
  const poll = () => bot.pollOnce(update => routeTelegramUpdate({ config, tasks, alwaysOn, ops, ingressToken,
    telegramOwnerId: owner, approvalButtons: buttons, isCurrentTelegram: () => settings.getTelegramStored().allowedUserId === String(owner),
    canReadImages: () => false }, bot, update));
  let approvalId = '';
  const decide = (body: object) => fetch(`http://127.0.0.1:${config.port}/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
    method: 'POST', headers: { authorization: 'Bearer '+config.apiToken, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const seed = (preview = '保存文章核验步骤。') => {
    const content = '---\nname: check\ndescription: Verify an article.\n---\n\n' + preview + '\n';
    const draft = draftSkill(home, 'check', content, null);
    parkWorkspaceEdit({ tasks, ops, sse, artifactsDir: config.artifactsDir }, task, runId, draft, () => {});
    approvalId = ops.listPendingApprovals()[0]!.id;
    return approvalId;
  };
  return { gateway, tasks, ops, settings, dispatch, poll, decide, seed, send, reply, makeBot, bot,
    seedReminder: (at: string) => {
      parkReminder({ tasks, ops, sse, artifactsDir: config.artifactsDir }, task, runId,
        { at, text: '归还图书', channel: 'telegram' }, () => {}, settings.getTelegramStored());
      approvalId = ops.listPendingApprovals()[0]!.id;
      return approvalId;
    },
    photo: (messageId: number, replyTo?: number, fileId = 'picture01', sender = owner) => gateway.updates.push({
      update_id: ++updateId, message: { message_id: messageId, from: { id: sender }, chat: { id: owner, type: 'private' },
        photo: [{ file_id: fileId, file_size: png.length, width: 1, height: 1 }],
        reply_to_message: replyTo === undefined ? undefined : { message_id: replyTo } },
    }),
    photoQuestion: () => {
      parkWorkerClarification({ tasks, projects, ops, sse, alwaysOn, artifactsDir: config.artifactsDir },
        taskId, runId, { question: '请提供现场图。', reason: '需要参考原图。' }, () => {});
      const notice = alwaysOn.listPendingOutbox().find(row => row.kind === 'clarification_question')!;
      alwaysOn.markOutboxSent(notice.id, `tg:${owner}:${bot.account}:99`);
      return 99;
    },
    replyToLegacyQuestion: () => {
      ops.setKv(telegramLegacyAccountKey, bot.account);
      parkWorkerClarification({ tasks, projects, ops, sse, alwaysOn, artifactsDir: config.artifactsDir },
        taskId, runId, { question: '选哪种格式？', reason: '两种输出需要不同结构。' }, () => {});
      const notice = alwaysOn.listPendingOutbox().find(row => row.kind === 'clarification_question')!;
      alwaysOn.markOutboxSent(notice.id, `tg:${owner}:98`);
      reply(234, 98, '采用 JSON');
    },
    notice: () => buttons.sendNotice('待审批：保存 Skill', approvalId, true),
    restart: async () => {
      buttons.stop();
      await buttons.whenStopped();
      buttons = makeButtons();
      buttons.start();
    },
    close: async () => {
      buttons.stop();
      await buttons.whenStopped();
      await Promise.all([close(server), close(gateway.server)]);
      tx.close();
    },
  };
}

async function exercise(test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'pegas-telegram-buttons-'));
  for (const key of ['PEGAS_TELEGRAM_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    vi.stubEnv(key, undefined);
  }
  try {
    const f = await fixture(home);
    try { await test(f); }
    finally { await f.close(); }
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

describe('OPS-01 V3 Telegram approval callbacks', () => {
  it('requires the owner to view a reminder and binds the approved ticket to that account', async () => {
    await exercise(async f => {
      const at = new Date(Date.now() + 60_000).toISOString();
      const approvalId = f.seedReminder(at);
      const notice = (await f.notice())!;
      f.send(notice, 'apr:view', owner + 1);
      await f.poll();
      expect(f.gateway.messages.size).toBe(1);
      f.send(notice, 'apr:view');
      await f.poll();
      const preview = f.gateway.messages.get(2);
      expect(preview?.text).toContain('归还图书');
      expect(preview?.text).toContain(at);
      expect(preview?.text).toContain('Telegram 私聊');
      f.send(2, 'apr:ok');
      await f.poll();
      const resume = f.tasks.listRunsByTask(taskId).find(run => run.triggerKind === 'resume_child');
      expect(resume).toBeDefined();
      expect(f.ops.getKv(reminderTicketKey(resume!.id))).toMatchObject({ state: 'ready', approvalId, telegramAccount: f.bot.account });
      expect(f.ops.listSchedules()).toEqual([]);
    });
  });

  it('keeps the original recipient when Telegram is rebound before reminder approval', async () => {
    await exercise(async f => {
      const approvalId = f.seedReminder(new Date(Date.now() + 60_000).toISOString());
      const oldNotice = (await f.notice())!;
      const digest = getApprovalLock(f.ops, approvalId)?.sha256;
      const newOwner = owner + 1;
      f.settings.updateTelegram({ allowedUserId: String(newOwner) });
      const wrongPreview = formatTelegramApproval(f.ops, approvalId, telegramAccount(token, newOwner));
      expect(wrongPreview.text).not.toContain('归还图书');
      expect(wrongPreview.review).toBeUndefined();
      const staleCallback = f.send(oldNotice, 'apr:view');
      await f.poll();
      expect(f.gateway.responses.get(staleCallback)).toContain('停用');
      expect(f.gateway.messages.size).toBe(1);
      const approved = await f.decide({ decision: 'approved', expectedPayloadDigest: digest });
      expect(approved.status).toBe(409);
      expect(await approved.json()).toMatchObject({ error: 'reminder_telegram_account_changed' });
      expect(f.ops.getApproval(approvalId)?.status).toBe('pending');
      expect(f.tasks.listRunsByTask(taskId).filter(run => run.triggerKind === 'resume_child')).toEqual([]);
      expect(f.ops.listSchedules()).toEqual([]);
      expect(f.dispatch).not.toHaveBeenCalled();
      f.settings.updateTelegram({ allowedUserId: String(owner) });
      expect((await f.decide({ decision: 'approved', expectedPayloadDigest: digest })).status).toBe(200);
    });
  });

  it('lists and cancels an older active reminder across Telegram waiting pages', async () => {
    await exercise(async f => {
      const at = new Date(Date.now() + 60_000).toISOString();
      const oldest = 'reminder:oldest';
      const plan = { kind: ReminderScheduleKind, cronOrRunAt: at, nextRunAt: at, dispatchMode: 'auto' as const,
        payload: { reminderTelegramAccount: f.bot.account } };
      f.ops.createSchedule({ ...plan, id: oldest, title: '最早的提醒' });
      for (let i = 0; i < 50; i++) {
        f.ops.createSchedule({ ...plan, id: 'reminder:page-' + i, title: '新'.repeat(360) });
      }
      f.reply(302, 0, '/waiting');
      f.reply(303, 0, '/waiting 7');
      await f.poll();
      const first = f.gateway.messages.get(1)?.text ?? '';
      const last = f.gateway.messages.get(2)?.text ?? '';
      expect(first.length).toBeLessThan(4096);
      expect(first).toContain('/waiting 2');
      expect(first).not.toContain(oldest);
      expect(last).toContain('/cancel ' + oldest);
      f.reply(304, 0, '/cancel ' + oldest);
      await f.poll();
      await vi.waitFor(() => expect(f.ops.listSchedules(100).find(row => row.id === oldest)?.enabled).toBe(false));
    });
  });

  it('gates the preview by owner and exact message and closes old keyboards across a failed edit and restart', async () => {
    await exercise(async f => {
      f.seed('保存文章核验步骤。 https://example.com/private-draft');
      const messageId = (await f.notice())!;
      expect(f.gateway.messages.get(messageId)?.buttons.flat().map(x => x.callback_data)).toEqual(['apr:view', 'apr:no']);
      expect(f.gateway.edits).toEqual([]);
      expect(f.gateway.messages.get(messageId)?.text).not.toContain('保存文章核验步骤。');
      expect(f.gateway.messages.get(messageId)?.previewDisabled).toBe(true);
      const foreign = f.send(messageId, 'apr:view', owner+1);
      const separateChat = f.send(messageId, 'apr:view', owner, owner+9, 'group');
      const forged = f.send(123, 'apr:view');
      const early = f.send(messageId, 'apr:ok');
      const review = f.send(messageId, 'apr:view');
      expect(await f.poll()).toBe(5);
      expect(f.gateway.subscriptions()).toEqual(['message', 'callback_query']);
      expect(f.gateway.responses.get(foreign)).toContain('仅限');
      expect(f.gateway.responses.get(separateChat)).toContain('仅限');
      expect(f.gateway.responses.get(forged)).toContain('无法核验');
      expect(f.gateway.responses.get(early)).toContain('先查看');
      expect(f.gateway.responses.get(review)).toContain('已发送');
      const replayView = f.send(messageId, 'apr:view');
      await f.poll();
      expect(f.gateway.responses.get(replayView)).toContain('已发送');
      expect(f.gateway.messages.size).toBe(2);
      const reviewed = f.gateway.messages.get(2)!;
      expect(reviewed.text).toContain('保存文章核验步骤。');
      expect(reviewed.previewDisabled).toBe(true);
      expect(reviewed.buttons.flat().map(x => x.callback_data)).toEqual(['apr:ok', 'apr:no']);
      expect(f.gateway.edits).toEqual([]);
      const deliveredButtons = [...f.gateway.messages.values()].flatMap(x => x.buttons.flat());
      expect(deliveredButtons).toHaveLength(4);
      expect(deliveredButtons.map(x => Buffer.byteLength(x.callback_data, 'utf8')).every(n => n > 0 && n <= 64)).toBe(true);

      f.gateway.failEditing(true);
      const [approved, repeated] = [f.send(2, 'apr:ok'), f.send(2, 'apr:ok')];
      await f.poll();
      expect(f.gateway.responses.get(approved)).toBe('这项审批已批准。');
      expect(f.gateway.responses.get(repeated)).toBe('这项审批已批准。');
      expect(f.dispatch).toHaveBeenCalledOnce();
      expect(f.tasks.listRunsByTask(taskId).filter(r => r.triggerKind === 'resume_child')).toHaveLength(1);
      expect(reviewed.buttons).not.toEqual([]);
      f.gateway.failEditing(false);
      await f.restart();
      await vi.waitFor(() => expect([...f.gateway.messages.values()].every(x => x.buttons.length === 0)).toBe(true));
      const oldCancel = f.send(messageId, 'apr:no');
      await f.poll();
      expect(f.gateway.responses.get(oldCancel)).toBe('这项审批已批准。');
    });
  });

  it('rejects old account actions and leaves sensitive previews on the desktop', async () => {
    await exercise(async f => {
      const approvalId = f.seed('超出私聊预览范围。'.repeat(400));
      const messageId = (await f.notice())!;
      await vi.waitFor(() => expect(f.gateway.messages.get(messageId)?.buttons).not.toEqual([]));
      const view = f.send(messageId, 'apr:view');
      await f.poll();
      expect(f.gateway.responses.get(view)).toContain('桌面');
      expect(f.gateway.messages.size).toBe(1);
      f.settings.updateTelegram({ allowedUserId: '999' });
      const stale = f.send(messageId, 'apr:no');
      await f.poll();
      expect(f.gateway.responses.get(stale)).toContain('停用');
      expect(f.ops.getApproval(approvalId)?.status).toBe('pending');
      expect(f.dispatch).not.toHaveBeenCalled();
    });
  });

  it('commits exactly one decision in a race between desktop approval and Telegram stop', async () => {
    await exercise(async f => {
      const approvalId = f.seed();
      const messageId = (await f.notice())!;
      await vi.waitFor(() => expect(f.gateway.messages.get(messageId)?.buttons).not.toEqual([]));
      const pressed = f.send(messageId, 'apr:no');
      const digest = getApprovalLock(f.ops, approvalId)?.sha256;
      const result = await Promise.all([f.decide({ decision: 'approved', expectedPayloadDigest: digest }), f.poll()]);
      expect([200, 409]).toContain(result[0].status);
      const approved = result[0].ok;
      expect(f.gateway.responses.get(pressed)).toBe(approved ? '这项审批已批准。' : '这项审批已中止。');
      expect(f.ops.getApproval(approvalId)?.status).toBe(approved ? 'approved' : 'rejected');
      expect(f.dispatch).toHaveBeenCalledTimes(Number(approved));
      expect(f.tasks.listRunsByTask(taskId)).toHaveLength(approved ? 2 : 1);
      await vi.waitFor(() => expect(f.gateway.messages.get(messageId)?.buttons).toEqual([]), { timeout: 4_000 });
    });
  });

  it('continues the bound Worker clarification from a notice sent before the upgrade', async () => {
    await exercise(async f => {
      f.replyToLegacyQuestion();
      expect(await f.poll()).toBe(1);
      expect(f.dispatch).toHaveBeenCalledOnce();
      expect(f.tasks.listRunsByTask(taskId).filter(run => run.triggerKind === 'resume_child')).toHaveLength(1);
    });
  });

  it('binds a captionless clarification photo once and projects the visual-model requirement to Telegram', async () => {
    await exercise(async f => {
      const question = f.photoQuestion();
      f.photo(238, question, 'picture01', owner + 1);
      f.photo(239, question);
      f.photo(239, question);
      expect(await f.poll()).toBe(3);
      expect(f.gateway.photoTraffic()).toEqual({ metadataReads: 1, downloads: 1 });
      expect(f.dispatch).toHaveBeenCalledOnce();
      const resume = f.tasks.listRunsByTask(taskId).filter(run => run.triggerKind === 'resume_child');
      expect(resume).toHaveLength(1);
      expect(f.ops.getKv(runInputKey(resume[0]!.id))).toMatchObject({
        attachments: [{ originalName: 'Telegram-239.png', mimeType: 'image/png' }],
        clarifications: [{ answer: '请用我发送的图片作为答复。' }],
      });
      expect([...f.gateway.messages.values()].map(message => message.text)).toEqual([expect.stringContaining('启用读图')]);
      expect(canNotifyTelegramTask(f.ops, taskId, f.bot.account)).toBe(true);
      const replacement = telegramAccount(token, owner + 1);
      expect(canNotifyTelegramTask(f.ops, taskId, replacement)).toBe(false);
      expect(() => bindTelegramTaskAccount(f.ops, taskId, replacement)).toThrow(/手机来源已变更/);
    });
  });

  it('replays an owner photo after a lost Telegram response without creating another answer or Run', async () => {
    await exercise(async f => {
      f.photo(240, f.photoQuestion());
      f.gateway.loseSend();
      await expect(f.poll()).rejects.toThrow();
      expect(f.gateway.sendAttempts()).toBe(1);
      const first = f.tasks.listRunsByTask(taskId).find(run => run.triggerKind === 'resume_child');
      expect(first).toBeDefined();
      expect(await f.poll()).toBe(1);
      expect(await f.poll()).toBe(0);
      expect(f.dispatch).toHaveBeenCalledOnce();
      expect(f.tasks.listRunsByTask(taskId).filter(run => run.triggerKind === 'resume_child')).toEqual([first]);
      expect(f.tasks.listTimelineEvents(20, taskId).filter(event => event.kind === 'user_message')).toHaveLength(1);
      expect(f.ops.getKv(runInputKey(first!.id))).toMatchObject({
        attachments: [{ originalName: 'Telegram-240.png', mimeType: 'image/png' }],
      });
      expect(f.gateway.photoTraffic()).toEqual({ metadataReads: 1, downloads: 1 });
      expect(f.gateway.messages.size).toBe(1);
      expect(f.gateway.sendAttempts()).toBe(2);
    });
  });

  it('skips a bad photo locator and processes the next update without downloading its path', async () => {
    await exercise(async f => {
      const question = f.photoQuestion();
      f.photo(250, question, 'bad-path');
      f.reply(251, question, '先按现有描述处理');
      expect(await f.poll()).toBe(2);
      expect(f.gateway.photoTraffic()).toEqual({ metadataReads: 1, downloads: 0 });
      expect(f.dispatch).toHaveBeenCalledOnce();
      expect(f.gateway.messages.get(1)?.text).toContain('请重新发送');
    });
  });

  it('requires a fresh account-bound review to approve a legacy card', async () => {
    await exercise(async f => {
      const id = f.seed();
      f.ops.setKv(telegramLegacyAccountKey, f.bot.account);
      f.ops.setKv(telegramApprovalReviewKey(`tg:${owner}:98`), {
        approvalId: id, taskId, runId, digest: getApprovalLock(f.ops, id)?.sha256,
      });
      f.reply(100, 98, '批准');
      await f.poll();
      expect(f.ops.getApproval(id)?.status).toBe('pending');
      expect(f.gateway.messages.get(1)?.text).toContain('先回复');
      f.reply(101, 98, '查看修改');
      await f.poll();
      expect(f.gateway.messages.get(2)?.text).toContain('保存文章核验步骤');
      f.reply(102, 2, '批准');
      await f.poll();
      expect(f.ops.getApproval(id)?.status).toBe('approved');
      expect(f.dispatch).toHaveBeenCalledOnce();
    });
  });

  it('keeps the binding of a successfully delivered card when the account is reloaded during send', async () => {
    await exercise(async f => {
      f.seed();
      const hold = f.gateway.holdSend();
      const notice = f.notice();
      try {
        await hold.started;
        const replacement = f.restart();
        hold.release();
        const messageId = (await notice)!;
        await replacement;
        await vi.waitFor(() => expect(f.gateway.messages.get(messageId)?.buttons.flat().map(x=>x.callback_data)).toContain('apr:view'));
        expect(f.gateway.messages.size).toBe(1);
      } finally {
        hold.release();
        await notice;
      }
    });
  });

  it('acknowledges an interrupted chat and advances to the next Telegram command', async () => {
    await exercise(async f => {
      const text = '简单聊一句';
      const message = routingClarificationKey(`telegram:${owner}`, `tg:${owner}:${f.bot.account}:20`, {
        text, mode: 'auto', taskId: null, replyToTaskId: null, deliveryIntent: 'steer', attachments: [],
      })!;
      f.ops.setKv(message.key, { fingerprint: message.fingerprint, chatPending: true });
      for (const [id, caption] of [[20, text], [21, '/tasks']] as const) {
        f.gateway.updates.push({
          update_id: id, message: { message_id: id, from: { id: owner }, chat: { id: owner, type: 'private' }, text: caption },
        });
      }
      expect(await f.poll()).toBe(2);
      expect(f.ops.getKv('telegram_last_update_id.' + f.bot.account)).toBe(21);
      expect([...f.gateway.messages.values()].map((value) => value.text)).toEqual([
        expect.stringContaining('上一次回复已中断'), expect.stringContaining('核对文章'),
      ]);
      expect(await f.poll()).toBe(0);
    });
  });

  it('waits for an in-flight update to settle and cannot regress the saved poll cursor', async () => {
    await exercise(async f => {
      const { resolve: entered, promise: oldStarted } = Promise.withResolvers<void>();
      const { resolve: release, promise: oldDone } = Promise.withResolvers<void>();
      f.gateway.updates.push({ update_id: 10, message: { message_id: 10, chat: { id: owner }, text: 'first' } });
      f.bot.startPolling(async () => { entered(); await oldDone; });
      try {
        await oldStarted;
        f.bot.stop();
        const stopped = f.bot.whenStopped()!;
        const complete = vi.fn();
        void stopped.then(complete);
        await Promise.resolve();
        expect(complete).not.toHaveBeenCalled();
        f.gateway.updates.push({ update_id: 11, message: { message_id: 11, chat: { id: owner }, text: 'second' } });
        await f.makeBot().pollOnce(async () => {});
        release();
        await stopped;
        expect(f.ops.getKv('telegram_last_update_id.' + f.bot.account)).toBe(11);
      } finally { release(); f.bot.stop(); await f.bot.whenStopped(); }
    });
  });
});
