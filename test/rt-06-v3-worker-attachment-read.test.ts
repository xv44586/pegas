import { randomUUID } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '@pegas/contracts';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { loadConfig } from '../server/src/config.js';
import { ContextAssembler } from '../server/src/domain/context-assembler.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { readUploadedImage, readUploadedText, saveUploadedAttachment, type UploadedAttachment } from '../server/src/domain/uploaded-attachments.js';
import type { ExecutionRequest } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { recordWorkerApproval } from '../server/src/executor/run-approval.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { taskExternalTaintKey } from '../server/src/mcp/external-mcp-run.js';
import { WorkerStepBudget } from '../server/src/executor/worker-step-budget.js';
import { parkWorkerAtToolBudget } from '../server/src/executor/worker-budget-continuation.js';
import { recoverWorkspaceEditRuns } from '../server/src/executor/workspace-approval.js';
import { claimDurableRun, dispatchQueuedResume, runInputKey } from '../server/src/scheduler/approval-resume.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const fixtureIds = vi.hoisted(() => ({ next: null as string | null }));
vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>();
  return { ...crypto, randomUUID() {
    const next = fixtureIds.next;
    fixtureIds.next = null;
    return next ?? crypto.randomUUID();
  } };
});

type StartedTask = { task: Task; runId: string; cap: { socketPath: string; secret: string } };

const contentA = 'ALPHA_EXPECTED_BODY';
const contentB = 'BETA_NOT_GRANTED_BODY';
const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aobkAAAAASUVORK5CYII=';

async function withFixture(test: (value: ReturnType<typeof fixture>) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-rt06-'));
  const data = fixture(home);
  try {
    await data.bridge.start();
    await new Promise<void>((resolve) => data.server.listen(0, '127.0.0.1', resolve));
    data.config.port = (data.server.address() as AddressInfo).port;
    await test(data);
  } finally {
    await data.runManager.cancelAllActive();
    await data.bridge.close();
    await new Promise<void>((resolve) => data.server.close(() => resolve()));
    data.tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function fixture(home: string) {
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1', PEGAS_MAX_RUN_STEPS: '8' });
  const tx = new TransactionManager(config.dbPath);
  const ops = new OpsRepository(tx);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const projects = new ProjectRepository(tx);
  const settings = new SettingsService(ops, {});
  const sse = new SseHub();
  const bridge = new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir, new MemoryRepository(tx), tasks);
  const captured = new Map<string, ExecutionRequest>();
  let nextStartFailure: string | undefined;
  const executors = new ExecutorRegistry();
  executors.register({
    id: 'pi',
    async healthCheck() { return { ok: true }; },
    async startRun(input) {
      if (nextStartFailure) {
        const message = nextStartFailure;
        nextStartFailure = undefined;
        throw new Error(message);
      }
      captured.set(input.runId, input);
      let finish!: () => void;
      const stopped = new Promise<void>((resolve) => { finish = resolve; });
      return {
        pgid: process.pid, async *events() { await stopped; }, async cancel() { finish(); }, async steer() {}, async resolveApproval() {},
      };
    },
  });
  const context = new ContextAssembler(config.memoryDir, config.projectsDir, config.artifactsDir, new PrivacyMasker());
  const runManager = new RunManager({
    stores: { projects, tasks, ops, settings },
    runtime: { config, executors, contextAssembler: context, bridge },
    control: { sse },
  });
  const { server } = createApiServer({ config, tx, ops, tasks, projects, sse, executors, runManager });
  const api = (path: string, payload?: unknown) => fetch(`http://127.0.0.1:${config.port}${path}`, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(3000),
  });
  const upload = async (content: string | Buffer, filename = 'input.txt', mimeType = 'text/plain'): Promise<UploadedAttachment> => {
    const response = await api('/v1/uploads', { filename, mimeType, base64: Buffer.from(content).toString('base64') });
    expect(response.status).toBe(201);
    return (await response.json()).attachment as UploadedAttachment;
  };
  const start = async (text: string, attachments: UploadedAttachment[]): Promise<StartedTask> => {
    const response = await api('/v1/messages', { text, mode: 'task', attachments: attachments.map(({ id }) => ({ id, path: 'untrusted-input' })) });
    expect(response.status).toBe(201);
    const { task } = await response.json() as { task: Task };
    const runId = task.activeRunId!;
    await vi.waitFor(() => expect(tasks.getRun(runId)?.startedAt).toBeTruthy());
    const cap = JSON.parse(readFileSync(captured.get(runId)!.capabilityFilePath, 'utf8')) as StartedTask['cap'];
    return { task, runId, cap };
  };
  return { config, tx, ops, tasks, sse, server, bridge, runManager, captured, api, upload, start, settings,
    failNextStart: (message: string) => { nextStartFailure = message; } };
}

function invoke(cap: StartedTask['cap'], attachmentId: string, callId: string, offset?: number) {
  return new Promise<{ status: number; body: { ok?: boolean; error?: string;
    data?: { text: string; nextOffset: number | null; image?: { data: string; mimeType: string } } } }>((resolve, reject) => {
    const payload = JSON.stringify({ tool: 'read_attachment', callId, args: { attachmentId, offset } });
    const req = request({
      socketPath: cap.socketPath, path: '/bridge/attachment', method: 'POST',
      headers: { 'x-pegas-cap': cap.secret, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (response) => {
      let result = '';
      response.setEncoding('utf8').on('data', (chunk: string) => { result += chunk; });
      response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(result) }));
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('attachment tool timed out')));
    req.end(payload);
  });
}

describe('RT-06 attachment reads bound to a V3 Run', () => {
  it('reads a sealed image using its content type and rejects mislabeled or replaced bytes', async () => {
    await withFixture(async ({ config, ops, upload }) => {
      const image = await upload(Buffer.from(pngBase64, 'base64'), 'picture.png', 'image/jpeg');
      const read = (attachment: UploadedAttachment) => readUploadedImage(config.inboxFilesDir, attachment, ops);
      expect(read(image)).toEqual({ mimeType: 'image/png', data: pngBase64 });
      const invalid = await upload('plain text', 'invalid.jpg', 'image/jpeg');
      expect(() => read(invalid)).toThrow(/PNG 或 JPEG/);
      const oversized = await upload(Buffer.alloc(3 * 1024 * 1024 + 1), 'oversized.png');
      expect(() => read(oversized)).toThrow(/3 MiB/);
      writeFileSync(image.path, Buffer.from(pngBase64, 'base64').fill(0));
      expect(() => read(image)).toThrow(/重新上传/);
    });
  });

  it('keeps images within the active Run and approved model, and persists only the taint and receipt metadata', async () => {
    await withFixture(async ({ captured, tasks, ops, settings, upload, start }) => {
      const image = await upload(Buffer.from(pngBase64, 'base64'), 'picture.png');
      const disabled = await start('查看图片', [image]);
      expect((await invoke(disabled.cap, image.id, 'disabled')).body.error).toBe('attachment_vision_disabled');
      const { profile, model } = settings.getActiveProvider();
      settings.update({ providers: [{ id: profile.id, visionModel: model }] });
      expect((await invoke(disabled.cap, image.id, 'no-retroactive-grant')).body.error).toBe('attachment_vision_disabled');
      const enabled = await start('读取这张图', [image]);
      const foreign = await upload(Buffer.from(pngBase64, 'base64'), 'other.png');
      expect((await invoke(enabled.cap, foreign.id, 'foreign')).body.error).toBe('attachment_not_granted');
      expect((await invoke(enabled.cap, image.id, 'offset', 1)).body.error).toBe('attachment_offset_invalid');
      expect(ops.getKv(taskExternalTaintKey(enabled.task.id))).toBeNull();
      expect((await invoke(enabled.cap, image.id, 'granted')).body.data?.image).toEqual({ data: pngBase64, mimeType: 'image/png' });
      expect(ops.getKv(taskExternalTaintKey(enabled.task.id))).toEqual({ serverId: 'attachment', tool: 'read_attachment' });
      expect(JSON.stringify(captured.get(enabled.runId)?.attachmentToolReceipt?.('granted'))).not.toContain(pngBase64);
      expect(readFileSync(tasks.getRun(enabled.runId)!.contextSnapshotPath!, 'utf8')).not.toContain(pngBase64);
      settings.update({ providers: [{ id: profile.id, baseUrl: 'https://model.example/v1', visionModel: model }] });
      expect(settings.getActiveProvider().profile.visionModel).toBeNull();
      expect((await invoke(enabled.cap, image.id, 'after-rebind')).body.error).toBe('attachment_vision_disabled');
    });
  });

  it.each([false, true])('retries a failed image Run with the same sealed receipt (missing Run input: %s)', async (missingInput) => {
    await withFixture(async ({ api, captured, tasks, ops, settings, upload, failNextStart }) => {
      const image = await upload(Buffer.from(pngBase64, 'base64'), 'retry.png');
      failNextStart('当前模型未启用读图。');
      const submitted = await api('/v1/messages', { text: '读这张图', mode: 'task', attachments: [{ id: image.id }] });
      const { task } = await submitted.json() as { task: Task };
      const failedRunId = task.activeRunId!;
      await vi.waitFor(() => expect(tasks.getRun(failedRunId)?.status).toBe('failed'));
      if (missingInput) ops.deleteKv(runInputKey(failedRunId));
      const details = await (await api(`/v1/tasks/${task.id}`)).json();
      expect(details.retryRunId).toBe(failedRunId);
      const { profile, model } = settings.getActiveProvider();
      settings.update({ providers: [{ id: profile.id, visionModel: model }] });
      const retry = { expectedFailedRunId: failedRunId, requireRoutedReplay: true };
      const response = await api(`/v1/tasks/${task.id}/reopen`, retry);
      expect(response.status).toBe(200);
      const { runId } = await response.json() as { runId: string };
      await vi.waitFor(() => expect(captured.get(runId)?.llmBinding?.visionEnabled).toBe(true));
      expect(ops.getKv(runInputKey(runId))).toMatchObject({ attachments: [{ id: image.id }] });
      const cap = JSON.parse(readFileSync(captured.get(runId)!.capabilityFilePath, 'utf8')) as StartedTask['cap'];
      expect((await invoke(cap, image.id, 'retried-read')).body.data?.image?.data).toBe(pngBase64);
      expect((await api(`/v1/tasks/${task.id}/reopen`, retry)).status).toBe(409);
      expect(tasks.listRunsByTask(task.id)).toHaveLength(2);
    });
  });

  it('provides each standalone Run exactly its own input and leaves raw paths and content out of snapshot and receipt', async () => {
    await withFixture(async ({ captured, tasks, ops, runManager, upload, start }) => {
      const a = await upload(contentA, 'same.txt');
      const b = await upload(contentB, 'same.txt');
      const [first, second] = await Promise.all([start('处理甲文件', [a]), start('处理乙文件', [b])]);
      const worker = captured.get(first.runId)!;
      expect(worker.workspaceToolReceipt).toBeUndefined();
      expect(worker.context.attachmentCatalog).toEqual([{ id: a.id, name: 'same.txt', format: 'text' }]);
      expect(worker.context.attachments).toEqual([]);
      expect((await invoke(first.cap, a.id, 'own-file')).body.data?.text).toBe(contentA);
      expect((await invoke(second.cap, b.id, 'own-file')).body.data?.text).toBe(contentB);
      expect((await invoke(first.cap, b.id, 'foreign-file')).body.error).toBe('attachment_not_granted');
      expect((await invoke(second.cap, a.id, 'foreign-file')).body.error).toBe('attachment_not_granted');
      const receipt = worker.attachmentToolReceipt?.('own-file');
      expect(receipt).toMatchObject({ toolName: 'read_attachment', argsPreview: a.id, ok: true });
      const snapshot = readFileSync(tasks.getRun(first.runId)!.contextSnapshotPath!, 'utf8');
      const inventory: string = JSON.parse(snapshot).sections.toolsAndMcp;
      expect(inventory).toBe(worker.context.sections?.toolsAndMcp);
      expect(inventory).toMatch(/^Registered Pegas tools: [a-z_, ]*read_attachment\.$/);
      const registered = inventory.slice('Registered Pegas tools: '.length, -1).split(', ');
      expect(registered).toContain('pegas_schedule_followup');
      for (const ungranted of ['read_file', 'edit_file', 'memory_save', 'schedule_followup']) {
        expect(registered).not.toContain(ungranted);
      }
      for (const privateValue of [contentA, contentB, a.path, b.path]) {
        expect(snapshot).not.toContain(privateValue);
        expect(JSON.stringify(receipt)).not.toContain(privateValue);
      }
      ops.setKv(runInputKey(first.runId), { attachments: [] });
      expect((await invoke(first.cap, a.id, 'revoked-grant')).body.error).toBe('attachment_not_granted');
      await runManager.cancel(first.task.id);
      expect((await invoke(first.cap, a.id, 'previous-run')).status).toBe(401);
    });
  });

  it('paginates long lines without splitting characters or exposing credentials at a page boundary', async () => {
    await withFixture(async ({ upload, start }) => {
      const privateLooking = 'Bearer ' + 'syntheticToken'.repeat(3);
      const text = '甲'.repeat(11_999) + '😀' + privateLooking + '\n' + contentA;
      const attachment = await upload(text);
      const run = await start('读取整段文本', [attachment]);
      const page = (await invoke(run.cap, attachment.id, 'first-page')).body.data!;
      expect(page.text).toHaveLength(11_999);
      expect(page.nextOffset).toBe(11_999);
      const next = (await invoke(run.cap, attachment.id, 'next-page', page.nextOffset!)).body.data!;
      expect(next.text).toBe('😀Bearer [REDACTED_AUTH]\n' + contentA);
      expect(next.nextOffset).toBeNull();
      expect((await invoke(run.cap, attachment.id, 'next-page')).status).toBe(409);
      expect((await invoke(run.cap, attachment.id, 'split-char', 12_000)).body.error).toBe('attachment_offset_invalid');
    });
  });

  it('rejects in-place modification, equal-size replacement, symlinks, hardlinks and missing upload proof', async () => {
    await withFixture(async ({ config, ops, upload }) => {
      const edited = await upload('old');
      writeFileSync(edited.path, 'new');
      expect(() => readUploadedText(config.inboxFilesDir, edited, ops)).toThrow(/重新上传/);
      const replaced = await upload('old');
      renameSync(replaced.path, join(config.homeDir, 'previous'));
      writeFileSync(replaced.path, 'old');
      expect(() => readUploadedText(config.inboxFilesDir, replaced, ops)).toThrow(/重新上传/);
      const hard = await upload('original');
      linkSync(hard.path, join(config.homeDir, 'linked-copy'));
      expect(() => readUploadedText(config.inboxFilesDir, hard, ops)).toThrow(/重新上传/);
      const soft = await upload('original');
      rmSync(soft.path);
      symlinkSync(join(config.homeDir, 'previous'), soft.path);
      expect(() => readUploadedText(config.inboxFilesDir, soft, ops)).toThrow(/重新上传/);
      const legacy = saveUploadedAttachment(config.inboxFilesDir, { filename: 'legacy.txt', mimeType: 'text/plain', base64: 'eA==' });
      expect(() => readUploadedText(config.inboxFilesDir, legacy, ops)).toThrow(/重新上传/);
    });
  });

  it('never adopts a new upload under an older receipt after its directory is gone', async () => {
    await withFixture(async ({ config, ops, upload }) => {
      const old = await upload('original', 'same.txt');
      const key = `upload.${old.id}`;
      const receipt = ops.getKv(key);
      rmSync(dirname(old.path), { recursive: true });
      fixtureIds.next = `${old.id.slice(4)}-0000-4000-8000-000000000000`;
      expect(() => saveUploadedAttachment(config.inboxFilesDir, { filename: 'same.txt', base64: 'bmV3LWZpbGU=' }, ops)).toThrow(/标识冲突/);
      expect(ops.getKv(key)).toEqual(receipt);
      expect(() => readUploadedText(config.inboxFilesDir, old, ops)).toThrow(/重新上传/);
    });
  });

  it('cleans up an owned failed write and leaves a replaced file intact', async () => {
    await withFixture(async ({ config, ops }) => {
      const persist = vi.spyOn(ops, 'insertKvIfAbsent');
      const home = config.homeDir;
      const firstId = '11111111';
      fixtureIds.next = `${firstId}-0000-4000-8000-000000000000`;
      persist.mockImplementationOnce(() => { throw new Error('fixture database failure'); });
      const create = () => saveUploadedAttachment(config.inboxFilesDir, { filename: 'same.txt', base64: 'bmV3LWZpbGU=' }, ops);
      expect(create).toThrow('fixture database failure');
      expect(() => readFileSync(join(config.inboxFilesDir, `att-${firstId}`, 'same.txt'))).toThrow(/ENOENT/);
      const secondId = '22222222';
      const replacement = join(config.inboxFilesDir, `att-${secondId}`, 'same.txt');
      fixtureIds.next = `${secondId}-0000-4000-8000-000000000000`;
      persist.mockImplementationOnce(() => {
        renameSync(replacement, join(home, 'saved-owned'));
        writeFileSync(replacement, 'another file');
        return false;
      });
      expect(create).toThrow(/标识冲突/);
      expect(readFileSync(replacement, 'utf8')).toBe('another file');
      expect(ops.getKv(`upload.att-${secondId}`)).toBeNull();
    });
  });

  it('reports unsupported formats, protected credentials, invalid encodings and the text limit', async () => {
    await withFixture(async ({ config, ops, upload }) => {
      const pdf = await upload('%PDF-1.7\nexample', 'file.pdf', 'text/plain');
      const secret = await upload('dummy data', '.env');
      const invalid = await upload(Buffer.from([0xff, 0xfe, 0x00]), 'body.txt');
      const large = await upload(Buffer.alloc(1024 * 1024 + 1, 0x61));
      expect(() => readUploadedText(config.inboxFilesDir, pdf, ops)).toThrow(/只能读取 UTF-8/);
      expect(() => readUploadedText(config.inboxFilesDir, secret, ops)).toThrow(/凭据文件/);
      expect(() => readUploadedText(config.inboxFilesDir, invalid, ops)).toThrow(/转换编码/);
      expect(() => readUploadedText(config.inboxFilesDir, large, ops)).toThrow(/限 1 MiB/);
    });
  });

  it.each(['approval', 'budget'] as const)('reconstructs the same %s continuation with its ordinary attachment after startup', async (kind) => {
    await withFixture(async ({ config, tx, ops, tasks, sse, api, upload, start, runManager }) => {
      const attachment = await upload(contentA);
      const original = await start('在暂停后仍需继续读取附件', [attachment]);
      const stores = { ops, tasks, sse, artifactsDir: config.artifactsDir };
      let endpoint: string;
      let payload: unknown;
      if (kind === 'approval') {
        recordWorkerApproval(stores, original.task, original.runId, {
          type: 'approval_needed', approvalId: 'approval-rt06-fixture', actionKind: 'human_intervention',
          summary: '需要继续读取吗？', payloadPreview: '{}',
        }, []);
        endpoint = '/v1/approvals/approval-rt06-fixture/resolve';
        payload = { decision: 'approved' };
      } else {
        const budget = new WorkerStepBudget(1);
        budget.steps = 1;
        parkWorkerAtToolBudget(stores, original.task, original.runId, budget);
        endpoint = `/v1/approvals/${encodeURIComponent(`budget:${original.runId}`)}/budget`;
        payload = { action: 'extend', steps: 2 };
      }
      const startRun = vi.spyOn(runManager, 'startRun').mockResolvedValue(undefined);
      const result = await api(endpoint, payload);
      expect(result.status).toBe(200);
      const { resumedRunId } = await result.json();
      expect(ops.getKv(runInputKey(resumedRunId))).toMatchObject({ attachments: [{ id: attachment.id }] });
      expect(claimDurableRun(ops, tasks, original.task.id, resumedRunId, 'resume_child')).toBe(true);
      recoverWorkspaceEditRuns(tx, ops, tasks);
      const queued = tasks.getRun(resumedRunId)!;
      expect(queued.status).toBe('queued');
      startRun.mockClear();
      await dispatchQueuedResume({ config, tasks, ops, runManager }, queued);
      expect(startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: original.task.id }), resumedRunId,
        expect.any(String), [expect.objectContaining({ id: attachment.id })], 'human',
        expect.objectContaining({ resumeFromRunId: original.runId }));
    });
  });

  it('opens a separate rework input scope and keeps older attachments behind the old capability', async () => {
    await withFixture(async ({ api, captured, runManager, tasks, upload, start }) => {
      const a = await upload(contentA);
      const b = await upload(contentB);
      const original = await start('原轮次处理附件', [a]);
      await runManager.cancel(original.task.id);
      const response = await api('/v1/messages', { text: '开始新的返工轮次', taskId: original.task.id,
        expectedRunId: original.runId, attachments: [{ id: b.id }] });
      expect(response.ok).toBe(true);
      const { task } = await response.json() as { task: Task };
      await vi.waitFor(() => expect(tasks.getRun(task.activeRunId!)?.startedAt).toBeTruthy());
      const worker = captured.get(task.activeRunId!)!;
      expect(task.id).toBe(original.task.id);
      expect(worker.context.attachmentCatalog?.map((entry) => entry.id)).toEqual([b.id]);
      const cap = JSON.parse(readFileSync(worker.capabilityFilePath, 'utf8')) as StartedTask['cap'];
      expect((await invoke(cap, b.id, 'new-file')).body.data?.text).toBe(contentB);
      expect((await invoke(cap, a.id, 'not-reused')).body.error).toBe('attachment_not_granted');
      expect((await invoke(original.cap, a.id, 'old-capability')).status).toBe(401);
    });
  });

  it('keeps the attachment read within the Worker tool budget', async () => {
    await withFixture(async ({ config, upload, start }) => {
      config.maxRunToolSteps = 1;
      const attachment = await upload(contentA);
      const started = await start('读取工具预算夹具', [attachment]);
      expect((await invoke(started.cap, attachment.id, 'first')).body.ok).toBe(true);
      expect((await invoke(started.cap, attachment.id, 'second')).status).toBe(429);
    });
  });
});
