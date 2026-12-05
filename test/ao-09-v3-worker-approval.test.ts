import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Task } from '@pegas/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { WorkspaceToolSession, type WorkspaceToolScope } from '../server/src/bridge/workspace-tools.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import type { ExecutorEvent } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { parkedRunProgress } from '../server/src/executor/run-approval.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { waitForParkedWorker } from '../server/src/executor/run-workspace.js';
import { applyWorkspaceEditTicket, parkWorkspaceEdit, recoverWorkspaceEditRuns, workspaceEditTicketKey } from '../server/src/executor/workspace-approval.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const oldContent = 'Before approval.\n';
const newContent = 'After approval.\n';
const version = createHash('sha256').update(oldContent).digest('hex');
const parkedRunId = 'run-parked';

const fileFault = vi.hoisted(() => ({ afterSync: undefined as (() => void) | undefined }));
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  return { ...fs, fsyncSync(fd: number) {
    fs.fsyncSync(fd);
    fileFault.afterSync?.();
  } };
});

function setup(home: string, seedRunning: boolean) {
  const config = loadConfig({ PEGAS_HOME: join(home, 'data'), PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: randomUUID() });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const projects = new ProjectRepository(tx);
  const executors = new ExecutorRegistry();
  const alwaysOn = new AlwaysOnRepository(tx);
  const now = new Date().toISOString();
  const task: Task = { id: 'task-approved', title: 'Edit fixture', intent: 'Edit the fixture', clarifiedGoal: null, projectId: null,
    executorId: 'pi', status: 'queued', activeRunId: parkedRunId, workspaceMode: { kind: 'none' }, mergedAt: null,
    reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now };
  tasks.insertTask(task);
  if (seedRunning) {
    tasks.writeAheadQueuedRun(task, parkedRunId);
    tasks.claimQueuedRun(task.id, parkedRunId);
  }
  const stop = vi.fn();
  const abortPark = vi.fn();
  const target = join(home, 'note.txt');
  writeFileSync(target, oldContent);
  const scope: WorkspaceToolScope = {
    authorize: () => ({ root: home, canEdit: true }), authorizeExternal: () => home, reserve() {}, abortPark,
    parkEdit: (operation) => parkWorkspaceEdit({ ops, tasks, sse, alwaysOn, artifactsDir: config.artifactsDir }, task, parkedRunId, operation, stop),
  };
  const session = new WorkspaceToolSession(scope);
  const edit = () => {
    expect(session.run({ callId: 'read', tool: 'read_file', args: { root: 'registered', path: 'note.txt' } })).toMatchObject({ ok: true });
    return session.run({ callId: 'edit', tool: 'edit_file', args: { root: 'registered', path: 'note.txt', version, oldText: oldContent, newText: newContent } });
  };
  const manager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config, executors },
    control: { sse },
  });
  const start = vi.spyOn(manager, 'startRun').mockResolvedValue(undefined);
  const { server } = createApiServer({ config, tx, tasks, projects, ops, executors, sse, alwaysOn, runManager: manager });
  return { config, tx, tasks, ops, task, session, scope, edit, stop, abortPark, target, start, server };
}

async function withApproval(test: (fixture: ReturnType<typeof setup> & { api: (path: string, input?: object) => Promise<Response> }) => Promise<void>, seedRunning = true) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-approval-v3-')));
  const fixture = setup(home, seedRunning);
  const { server, config, tx } = fixture;
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    await test({ ...fixture, api: (path, input) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
      ...(input ? { method: 'POST', body: JSON.stringify(input) } : {}), signal: AbortSignal.timeout(2500),
    }) });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}

async function approvalCard(api: Parameters<Parameters<typeof withApproval>[0]>[0]['api']) {
  const reply = await api('/v1/approvals');
  const { approvals } = await reply.json() as { approvals: { id: string; payloadDigest: string }[] };
  const [card] = approvals;
  if (!card) throw new Error('No pending approval card.');
  return { path: `/v1/approvals/${encodeURIComponent(card.id)}/resolve`, digest: card.payloadDigest };
}

describe('V3 Worker edit approval', () => {
  it.each([
    { type: 'completed', summary: 'Stale result from the parked Run' },
    { type: 'failed', error: 'Stale failure from the parked Run' },
  ] satisfies ExecutorEvent[])('ignores a buffered $type event from the old Run after approval continuation starts', async (terminal) => {
    await withApproval(async ({ api, config, tx, task, tasks, ops, start, edit }) => {
      const oldOutput = Promise.withResolvers<ExecutorEvent>();
      const nextOutput = Promise.withResolvers<ExecutorEvent>();
      const oldRead = Promise.withResolvers<void>();
      const sse = new SseHub();
      const notifications = new AlwaysOnRepository(tx);
      const executors = new ExecutorRegistry();
      executors.register({
        id: 'pi',
        async healthCheck() { return { ok: true }; },
        async startRun({ runId }) {
          const old = runId === parkedRunId;
          return {
            pgid: null,
            requiresStopConfirmation: true,
            async *events() {
              try { yield await (old ? oldOutput.promise : nextOutput.promise); }
              finally { if (old) oldRead.resolve(); }
            },
            async steer() {}, async resolveApproval() {}, async cancel() {},
          };
        },
      });
      const runner = new RunManager({
        stores: { projects: new ProjectRepository(tx), tasks, ops, alwaysOn: notifications },
        runtime: { config, executors },
        control: { sse },
      });
      start.mockImplementation(runner.startRun.bind(runner));
      try {
        await runner.startRun(task, parkedRunId);
        expect(tasks.getRun(parkedRunId)?.status).toBe('running');
        expect(edit()).toMatchObject({ parked: true });
        const { path, digest } = await approvalCard(api);
        const reply = await api(path, { decision: 'rejected', expectedPayloadDigest: digest, note: 'Retain the original file and report.' });
        expect(reply.status).toBe(200);
        const { resumedRunId } = await reply.json();
        await vi.waitFor(() => expect(tasks.getRun(resumedRunId)?.status).toBe('running'));
        oldOutput.resolve(terminal);
        await oldRead.promise;
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(runner.hasActiveHandle(task.id)).toBe(true);
        expect(tasks.getTask(task.id)).toMatchObject({ status: 'running', activeRunId: resumedRunId });
        expect(tasks.getRun(parkedRunId)?.status).toBe('waiting_approval');
        expect(tasks.getTimelineEventById(`delivery:${parkedRunId}`)).toBeNull();
        expect(tasks.listAuditByTask(task.id)).not.toContainEqual(expect.objectContaining({ runId: parkedRunId, entryType: 'run_failed' }));
        nextOutput.resolve({ type: 'completed', summary: 'Current Run result' });
        await vi.waitFor(() => expect(tasks.getTask(task.id)).toMatchObject({ status: 'completed', activeRunId: resumedRunId }));
        expect(notifications.listPendingOutbox().filter(row => row.kind === 'delivery_card')).toMatchObject([
          { runId: resumedRunId, timelineEventId: `delivery:${resumedRunId}` },
        ]);
      } finally {
        oldOutput.resolve(terminal);
        nextOutput.resolve({ type: 'completed', summary: 'Current Run result' });
        await runner.cancelAllActive();
      }
    }, false);
  });

  it('serializes approval and applies the exact authorized edit once in the resumed Run', async () => {
    await withApproval(async ({ api, task, tasks, ops, scope, edit, stop, start, target }) => {
      expect(edit()).toMatchObject({ parked: true });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(readFileSync(target, 'utf8')).toBe(oldContent);
      expect(tasks.getRun(parkedRunId)?.status).toBe('waiting_approval');
      const { path, digest } = await approvalCard(api);
      expect((await api(path, { decision: 'approved' })).status).toBe(409);
      expect((await api(path, { decision: 'approved', expectedPayloadDigest: ' ', expectedPayloadSha256: digest })).status).toBe(409);
      expect((await api(path, { decision: 'approved', expectedPayloadDigest: '0'.repeat(64) })).status).toBe(409);
      const decision = { decision: 'approved', expectedPayloadDigest: digest };
      const approvals = await Promise.all([api(path, decision), api(path, decision)]);
      expect(approvals.map((response) => response.status).sort()).toEqual([200, 409]);
      const { resumedRunId } = await approvals.find((response) => response.ok)!.json();
      expect(start).toHaveBeenCalledTimes(1);
      expect(tasks.claimQueuedRun(task.id, resumedRunId)).toBe(true);
      expect(() => applyWorkspaceEditTicket(ops, tasks, task, parkedRunId, scope)).not.toThrow();
      expect(readFileSync(target, 'utf8')).toBe(oldContent);
      expect(applyWorkspaceEditTicket(ops, tasks, task, resumedRunId, scope)).toContain('已执行');
      expect(applyWorkspaceEditTicket(ops, tasks, task, resumedRunId, scope)).toContain('已执行');
      expect(readFileSync(target, 'utf8')).toBe(newContent);
      expect(tasks.listAuditByTask(task.id).filter((row) => row.entryType === 'workspace_edit_applied')).toHaveLength(1);
    });
  });

  it('persists the decision even when the progress file cannot be written, and resumes with the rejection reason', async () => {
    await withApproval(async ({ api, config, tasks, ops, task, edit, stop, start, target }) => {
      writeFileSync(join(config.artifactsDir, task.id), 'injected checkpoint projection failure');
      ops.appendAudit({ taskId: task.id, runId: parkedRunId, entryType: 'tool_call', summary: 'Read note.txt', detail: {} });
      expect(edit()).toMatchObject({ parked: true });
      expect(stop).toHaveBeenCalledTimes(1);
      const { path } = await approvalCard(api);
      const rejection = await api(path, { decision: 'rejected', note: 'Keep the original note and write a summary.' });
      expect(rejection.status).toBe(200);
      const { resumedRunId } = await rejection.json();
      expect(ops.getKv(workspaceEditTicketKey(resumedRunId))).toBeNull();
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ id: task.id, status: 'queued' }), resumedRunId,
        expect.stringContaining('Keep the original note and write a summary.'), undefined, 'human', expect.objectContaining({ triggerKind: 'resume_child' }));
      expect(parkedRunProgress(tasks, task.id, parkedRunId)).toContain('已完成：Read note.txt');
      expect(readFileSync(target, 'utf8')).toBe(oldContent);
    });
  });

  it.each([
    "BEFORE INSERT ON approvals BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
    "BEFORE UPDATE OF status ON runs WHEN NEW.status = 'waiting_approval' BEGIN SELECT RAISE(IGNORE); END",
    "BEFORE UPDATE OF status ON tasks WHEN NEW.status = 'waiting_approval' BEGIN SELECT RAISE(IGNORE); END",
  ])('rolls back a failed park and blocks subsequent tool dispatch (%s)', async trigger => {
    await withApproval(async ({ tx, task, tasks, ops, session, edit, stop, abortPark, target }) => {
      tx.db.exec('CREATE TRIGGER fail_approval ' + trigger);
      expect(edit()).toMatchObject({ parked: true, ok: false });
      expect(abortPark).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
      expect(ops.listPendingApprovals()).toEqual([]);
      expect(new AlwaysOnRepository(tx).listPendingOutbox()).toEqual([]);
      expect(tasks.listAuditByTask(task.id, 10)).toEqual([]);
      expect(tasks.getRun(parkedRunId)?.status).toBe('running');
      expect(tasks.getTask(task.id)?.status).toBe('running');
      expect(() => session.run({ callId: 'late-call', tool: 'list_dir', args: { path: '.' } })).toThrow('stopping');
      expect(readFileSync(target, 'utf8')).toBe(oldContent);
    });
  });

  it('blocks protected paths across an external root boundary and rejects same-content target replacement', async () => {
    await withApproval(async ({ api, task, tasks, ops, scope, edit, target }) => {
      const dotConfig = join(scope.authorize().root, '.config');
      mkdirSync(join(dotConfig, 'gcloud'), { recursive: true });
      writeFileSync(join(dotConfig, 'gcloud', 'local.txt'), oldContent);
      const external = new WorkspaceToolSession({ ...scope, authorizeExternal: () => dotConfig });
      expect(external.run({ callId: 'list-config', tool: 'list_dir', args: { root: 'fixture', path: '.' } })).toMatchObject({ data: { entries: [] } });
      expect(external.run({ callId: 'read-config', tool: 'read_file', args: { root: 'fixture', path: 'gcloud/local.txt' } })).toMatchObject({ ok: false, error: 'workspace_path_denied' });
      expect(edit()).toMatchObject({ parked: true });
      const { path, digest } = await approvalCard(api);
      const response = await api(path, { decision: 'approved', expectedPayloadDigest: digest });
      expect(response.status).toBe(200);
      const { resumedRunId } = await response.json();
      renameSync(target, `${target}.before`);
      writeFileSync(target, oldContent);
      expect(tasks.claimQueuedRun(task.id, resumedRunId)).toBe(true);
      expect(() => applyWorkspaceEditTicket(ops, tasks, task, resumedRunId, scope)).toThrow('ordinary path');
      expect(readFileSync(target, 'utf8')).toBe(oldContent);
      expect(ops.getKv(workspaceEditTicketKey(resumedRunId))).toMatchObject({ state: 'not_executed' });
    });
  });

  it('recovers an unclaimed edit after restart and leaves an interrupted claim for manual reconciliation', async () => {
    await withApproval(async ({ api, task, tasks, tx, ops, scope, edit, target }) => {
      expect(edit()).toMatchObject({ parked: true });
      const { path, digest } = await approvalCard(api);
      const response = await api(path, { decision: 'approved', expectedPayloadDigest: digest });
      const { resumedRunId } = await response.json();
      const key = workspaceEditTicketKey(resumedRunId);
      const ticket = ops.getKv<{ approvalId: string; state: string }>(key)!;
      expect(tasks.claimQueuedRun(task.id, resumedRunId)).toBe(true);
      recoverWorkspaceEditRuns(tx, ops, tasks);
      expect(tasks.getTask(task.id)).toMatchObject({ activeRunId: resumedRunId, status: 'queued' });
      expect(tasks.claimQueuedRun(task.id, resumedRunId)).toBe(true);
      ops.setKv(key, { ...ticket, state: 'claimed' });
      recoverWorkspaceEditRuns(tx, ops, tasks);
      expect(tasks.getTask(task.id)).toMatchObject({ activeRunId: resumedRunId, status: 'failed' });
      expect(ops.getKv(key)).toMatchObject({ state: 'unknown' });
      expect(() => applyWorkspaceEditTicket(ops, tasks, task, resumedRunId, scope)).toThrow('无法自动重试');
      expect(readFileSync(target, 'utf8')).toBe(oldContent);
    });
  });

  it('rechecks the approved path after opening the descriptor', async () => {
    await withApproval(async ({ api, task, tasks, ops, scope, edit, target }) => {
      expect(edit()).toMatchObject({ parked: true });
      const { path, digest } = await approvalCard(api);
      const { resumedRunId } = await (await api(path, { decision: 'approved', expectedPayloadDigest: digest })).json();
      expect(tasks.claimQueuedRun(task.id, resumedRunId)).toBe(true);
      const backup = `${target}.backup`;
      const root = scope.authorize().root;
      let permissionChecks = 0;
      const swapping = { ...scope, authorizeExternal: () => {
        permissionChecks += 1;
        if (permissionChecks === 2) {
          renameSync(target, backup);
          writeFileSync(target, oldContent);
        }
        return root;
      } };
      expect(() => applyWorkspaceEditTicket(ops, tasks, task, resumedRunId, swapping)).toThrow();
      expect(readFileSync(target, 'utf8')).toBe(oldContent);
      expect(readFileSync(backup, 'utf8')).toBe(oldContent);
    });
  });

  it.skipIf(process.platform === 'win32').each([true, false])('keeps the authorized Run queued while an old parked Worker is still live (workspace record: %s)', async hasWorkspace => {
    await withApproval(async ({ api, task, tasks, tx, ops, edit, target }) => {
      const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      const closed = once(worker, 'close');
      await once(worker, 'spawn');
      let stopping = false;
      try {
        tx.db.prepare('UPDATE runs SET pgid = ? WHERE id = ?').run(worker.pid!, parkedRunId);
        if (hasWorkspace) ops.setKv(`run.workspace.${parkedRunId}`, { stopped: false });
        expect(edit()).toMatchObject({ parked: true });
        const { path, digest } = await approvalCard(api);
        const { resumedRunId } = await (await api(path, { decision: 'approved', expectedPayloadDigest: digest })).json();
        const waiting = waitForParkedWorker({ ops, tasks, sse: new SseHub() }, task.id, resumedRunId, parkedRunId, () => stopping);
        expect(tasks.getRun(resumedRunId)?.status).toBe('queued');
        expect(ops.getKv(workspaceEditTicketKey(resumedRunId))).toMatchObject({ state: 'ready' });
        expect(tasks.listAuditByTask(task.id).find((row) => row.runId === resumedRunId)?.summary).toContain('等待上一轮执行器退出');
        expect(readFileSync(target, 'utf8')).toBe(oldContent);
        expect(worker.exitCode).toBeNull();
        worker.kill('SIGTERM');
        await closed;
        expect(await waiting).toBe(true);
        expect(ops.getKv(`run.workspace.${parkedRunId}`)).toEqual(hasWorkspace ? { stopped: true } : null);
        expect(tasks.getRun(resumedRunId)?.status).toBe('queued');
      } finally {
        stopping = true;
        worker.kill('SIGTERM');
        await closed;
      }
    });
  });

  it('leaves a conflicting read-back for manual reconciliation without applying the edit twice', async () => {
    await withApproval(async ({ api, task, tasks, ops, scope, edit, target }) => {
      expect(edit()).toMatchObject({ parked: true });
      const { path, digest } = await approvalCard(api);
      const { resumedRunId } = await (await api(path, { decision: 'approved', expectedPayloadDigest: digest })).json();
      expect(tasks.claimQueuedRun(task.id, resumedRunId)).toBe(true);
      const concurrent = 'Another editor updated the file.\n';
      fileFault.afterSync = () => writeFileSync(target, concurrent);
      try {
        expect(() => applyWorkspaceEditTicket(ops, tasks, task, resumedRunId, scope)).toThrow('结果待核对');
      } finally {
        fileFault.afterSync = undefined;
      }
      expect(ops.getKv(workspaceEditTicketKey(resumedRunId))).toMatchObject({ state: 'unknown' });
      expect(() => applyWorkspaceEditTicket(ops, tasks, task, resumedRunId, scope)).toThrow('无法自动重试');
      expect(readFileSync(target, 'utf8')).toBe(concurrent);
      expect(tasks.listAuditByTask(task.id).filter((row) => row.entryType === 'workspace_edit_applied')).toEqual([]);
    });
  });
});
