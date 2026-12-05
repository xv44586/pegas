import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project, Task } from '../packages/contracts/src/index.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { executeWorkerHandback } from '../server/src/domain/handback-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeProject(id: string, name: string, dir: string): Project {
  const now = new Date().toISOString();
  return {
    id,
    name,
    description: `${name} description`,
    workspacePaths: [dir],
    worktreeBootstrapCmd: null,
    defaultExecutor: 'mock',
    mergePolicy: 'manual',
    allowedConnectionIds: [],
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  const now = new Date().toISOString();
  return {
    projectId: null,
    title: overrides.id,
    intent: overrides.id,
    clarifiedGoal: null,
    workspaceMode: { kind: 'none' },
    workerProfile: 'coding',
    executionMode: 'standard',
    executorId: 'mock',
    status: 'waiting_approval',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: `run-${overrides.id}`,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function unixRequest(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  secret: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: {
          'x-pegas-cap': secret,
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          resolve({ status: res.statusCode ?? 0, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('P0 Security Invariants — Approval Lock, Atomic ConsumedByRunId & LocalBridge Isolation', () => {
  it('enforces LocalBridge project/task isolation, fail-closed null taskId, safe per-run steer retention, and 0o700/0o600 permissions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-p0-bridge-'));
    tempDirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const projects = new ProjectRepository(tx);
    const memories = new MemoryRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());

    projects.upsert(makeProject('proj-a', 'Project A', join(dir, 'a')));
    projects.upsert(makeProject('proj-b', 'Project B', join(dir, 'b')));

    tasks.insertTask(makeTask({ id: 'task-a1', projectId: 'proj-a', status: 'completed' }));
    tasks.insertTask(makeTask({ id: 'task-b1', projectId: 'proj-b', status: 'completed' }));
    tasks.insertTask(makeTask({ id: 'task-solo', projectId: null, status: 'completed' }));

    const sockDir = join(dir, 'nested-sock-dir');
    const sockPath = join(sockDir, 'bridge.sock');
    const onHandback = vi.fn(async () => ({ ok: true }));
    const onScheduleFollowUp = vi.fn(() => ({ scheduled: true }));
    const bridge = new LocalBridgeServer(sockPath, dir, memories, tasks, { onHandback, onScheduleFollowUp });
    await bridge.start();

    try {
      // Socket parent directory is 0o700 and socket file is 0o600
      expect(statSync(sockDir).mode & 0o777).toBe(0o700);
      expect(statSync(sockPath).mode & 0o777).toBe(0o600);

      // 1. /bridge/search-tasks enforces projectId isolation
      const capA = JSON.parse(readFileSync(bridge.issueCapability('run-a', 'proj-a', 'task-a1'), 'utf-8')) as { secret: string };
      const searchA = await unixRequest(sockPath, 'POST', '/bridge/search-tasks', capA.secret, {});
      expect(searchA.status).toBe(200);
      const idsA = (searchA.json.items as Array<{ id: string }>).map((t) => t.id);
      expect(idsA).toEqual(['task-a1']);

      // cap.projectId === null with taskId returns only matching taskId
      const capSolo = JSON.parse(readFileSync(bridge.issueCapability('run-solo', null, 'task-solo'), 'utf-8')) as { secret: string };
      const searchSolo = await unixRequest(sockPath, 'POST', '/bridge/search-tasks', capSolo.secret, {});
      expect(searchSolo.status).toBe(200);
      expect((searchSolo.json.items as Array<{ id: string }>).map((t) => t.id)).toEqual(['task-solo']);

      // cap.projectId === null && cap.taskId === null returns empty list
      const capUnscoped = JSON.parse(readFileSync(bridge.issueCapability('run-null', null, null), 'utf-8')) as { secret: string };
      const searchUnscoped = await unixRequest(sockPath, 'POST', '/bridge/search-tasks', capUnscoped.secret, {});
      expect(searchUnscoped.status).toBe(200);
      expect(searchUnscoped.json.items).toEqual([]);

      // 2. cap.taskId === null fails closed with 403 on poll-steer, schedule-followup, handback
      const pollNull = await unixRequest(sockPath, 'GET', '/bridge/poll-steer?taskId=task-a1', capUnscoped.secret);
      expect(pollNull.status).toBe(403);
      const pollNullNoQuery = await unixRequest(sockPath, 'GET', '/bridge/poll-steer', capUnscoped.secret);
      expect(pollNullNoQuery.status).toBe(403);
      const followUpNull = await unixRequest(sockPath, 'POST', '/bridge/schedule-followup', capUnscoped.secret, {
        taskId: 'task-a1',
        delaySeconds: 60,
        prompt: 'follow up',
      });
      expect(followUpNull.status).toBe(403);
      const handbackNull = await unixRequest(sockPath, 'POST', '/bridge/handback', capUnscoped.secret, {
        taskId: 'task-a1',
        message: 'done',
        reason: 'blocked',
      });
      expect(handbackNull.status).toBe(403);
      expect(onHandback).not.toHaveBeenCalled();
      expect(onScheduleFollowUp).not.toHaveBeenCalled();

      // The database selects r2 before it receives its capability.
      const shared = makeTask({ id: 'task-shared', projectId: 'proj-a', status: 'running', activeRunId: 'r2' });
      tasks.insertTask(shared);
      const capR1 = JSON.parse(readFileSync(bridge.issueCapability('r1', 'proj-a', 'task-shared'), 'utf-8')) as { secret: string };

      bridge.enqueueSteer('task-shared', 'keep going with new instructions');
      const stalePoll = await unixRequest(sockPath, 'GET', '/bridge/poll-steer', capR1.secret);
      expect(stalePoll.status).toBe(409);
      bridge.revokeCapability('r1');
      const capR2 = JSON.parse(readFileSync(bridge.issueCapability('r2', 'proj-a', 'task-shared'), 'utf-8')) as { secret: string };

      // r1 is revoked (401), r2 still reads the queued steer instruction
      const pollR1 = await unixRequest(sockPath, 'GET', '/bridge/poll-steer', capR1.secret);
      expect(pollR1.status).toBe(401);
      const pollR2 = await unixRequest(sockPath, 'GET', '/bridge/poll-steer', capR2.secret);
      expect(pollR2.status).toBe(200);
      expect(pollR2.json.items).toEqual(['keep going with new instructions']);

      // Once r2 is also revoked, any subsequent queued steer is cleared
      tasks.updateTaskStatus('task-shared', 'completed', 'r2');
      bridge.enqueueSteer('task-shared', 'stale steer after last run');
      bridge.revokeCapability('r2');
      expect(bridge.pollSteers('task-shared')).toEqual([]);
    } finally {
      await bridge.close();
      tx.close();
    }
  });
  it('checks SQLite Run authority before serving any candidate bridge operation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-v3-bridge-run-'));
    tempDirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const socketPath = join(dir, 'bridge.sock');
    const bridge = new LocalBridgeServer(socketPath, dir, new MemoryRepository(tx), tasks);
    await bridge.start();
    try {
      const task = makeTask({ id: 'task-candidate', status: 'running' });
      const runId = task.activeRunId!;
      tasks.insertTask(task);
      tasks.writeAheadQueuedRun(task, runId);
      const memory = vi.fn(() => ({ items: [] }));
      const file = bridge.issueCapability(runId, null, task.id, {
        requireLiveRun: true,
        workspaceTools: { authorize: () => { throw new Error('Memory does not authorize files.'); }, reserve: () => undefined,
          memory: { run: memory, canPropose: () => false } },
      });
      const { secret } = JSON.parse(readFileSync(file, 'utf8'));
      const search = (operation: string) => unixRequest(socketPath, 'POST', '/bridge/workspace', secret, {
        tool: 'pegas_memory', callId: operation, args: { operation, ...(operation === 'search_memory' ? { query: 'fixture' } : {}) },
      });
      expect((await search('search_memory')).status).toBe(409);
      expect(tasks.claimQueuedRun(task.id, runId)).toBe(true);
      expect((await search('search_memory')).status).toBe(200);
      expect((await search('search_tasks')).status).toBe(200);
      expect((await unixRequest(socketPath, 'POST', '/bridge/search-memory', secret, {})).status).toBe(403);

      tasks.finishRun(runId, 'waiting_approval', null, null);
      expect((await search('search_memory')).status).toBe(409);
      tasks.updateTaskStatus(task.id, 'waiting_approval', runId);
      expect((await search('search_tasks')).status).toBe(409);
      tasks.updateTaskStatus(task.id, 'running', 'run-replacement');
      expect((await search('search_memory')).status).toBe(409);
      bridge.revokeCapability(runId);
      expect((await search('search_tasks')).status).toBe(401);
      expect(memory).toHaveBeenCalledTimes(2);
    } finally {
      await bridge.close();
      tx.close();
    }
  });
  it('authorizes typed workspace edits before effect and replays a matching call without writing again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-v3-bridge-workspace-'));
    tempDirs.push(dir);
    const root = join(dir, 'workspace');
    mkdirSync(root);
    const file = join(root, 'sample.txt');
    writeFileSync(file, 'one\n');
    writeFileSync(join(root, '.env'), 'private fixture\n');
    mkdirSync(join(root, '.aws'));
    writeFileSync(join(root, '.aws', 'credentials'), 'private fixture\n');
    const keychains = join(root, 'Library', 'Keychains');
    mkdirSync(keychains, { recursive: true });
    writeFileSync(join(keychains, 'fixture.keychain-db'), 'private fixture\n');
    writeFileSync(join(root, 'manual.md'), 'Owner instructions\n');
    symlinkSync(join(keychains, 'fixture.keychain-db'), join(root, 'credential-link.txt'));
    writeFileSync(join(dir, 'outside.txt'), 'outside fixture\n');
    symlinkSync(join(dir, 'outside.txt'), join(root, 'link.txt'));
    linkSync(join(dir, 'outside.txt'), join(root, 'hardlink.txt'));
    writeFileSync(join(root, 'binary.txt'), Buffer.from([0, 1]));
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const bridge = new LocalBridgeServer(join(dir, 'bridge.sock'), dir, new MemoryRepository(tx), tasks);
    await bridge.start();
    try {
      const task = makeTask({ id: 'task-tool', status: 'running', activeRunId: 'run-tool' });
      tasks.insertTask(task);
      tasks.writeAheadQueuedRun(task, 'run-tool');
      expect(tasks.claimQueuedRun(task.id, 'run-tool')).toBe(true);
      let canEdit = true;
      let reserved = 0;
      let remainingAuthorizationChecks = Infinity;
      const filePath = bridge.issueCapability('run-tool', null, task.id, {
        requireLiveRun: true,
        workspaceTools: {
          authorize: () => ({ root: realpathSync(root), canEdit: canEdit && remainingAuthorizationChecks-- > 0 }),
          authorizeExternal: (alias) => realpathSync(alias === 'library' ? join(root, 'Library') : keychains),
          reserve: () => { reserved += 1; },
        },
      });
      const { secret } = JSON.parse(readFileSync(filePath, 'utf8'));
      const invoke = (callId: string, tool: string, args: Record<string, unknown>) =>
        unixRequest(join(dir, 'bridge.sock'), 'POST', '/bridge/workspace', secret, { callId, tool, args });
      const attemptedVersion = createHash('sha256').update('one\n').digest('hex');
      const unread = await invoke('edit-unread', 'edit_file', { path: 'sample.txt', version: attemptedVersion, oldText: 'one', newText: 'three' });
      expect(unread.json).toMatchObject({ ok: false, error: 'workspace_version_required' });
      expect(readFileSync(file, 'utf8')).toBe('one\n');
      const read = await invoke('read-1', 'read_file', { path: 'sample.txt' });
      expect(read.status).toBe(200);
      expect(read.json).toMatchObject({ ok: true, data: { text: 'one\n', version: expect.any(String) } });
      const version = (read.json.data as { version: string }).version;
      const edit = { path: 'sample.txt', version, oldText: 'one', newText: 'two' };
      expect((await invoke('edit-1', 'edit_file', edit)).json).toMatchObject({ ok: true });
      expect(readFileSync(file, 'utf8')).toBe('two\n');
      expect((await invoke('edit-1', 'edit_file', edit)).json).toMatchObject({ ok: true });
      expect(reserved).toBe(3);
      expect((await invoke('edit-1', 'edit_file', { ...edit, newText: 'different' })).status).toBe(409);
      expect((await invoke('edit-2', 'edit_file', edit)).json).toMatchObject({ ok: false, error: 'workspace_version_changed' });
      for (const path of ['../outside.txt', '.env', '.aws/credentials', 'link.txt', 'hardlink.txt', 'binary.txt']) {
        expect((await invoke(`read-${reserved + 1}`, 'read_file', { path })).json).toMatchObject({ ok: false });
      }
      const list = await invoke('list-1', 'list_dir', { path: '.' });
      expect(list.json).toMatchObject({ ok: true, data: { entries: expect.arrayContaining([{ name: 'sample.txt', type: 'file' }]) } });
      expect(JSON.stringify(list.json)).not.toContain('.env');
      expect(JSON.stringify(list.json)).not.toContain('.aws');
      expect(JSON.stringify(list.json)).not.toContain('\"link.txt\"');
      expect((await invoke('read-foreign', 'read_file', { path: 'sample.txt', cwd: dir })).status).toBe(400);
      const legacy = await unixRequest(join(dir, 'bridge.sock'), 'POST', '/bridge/schedule-followup', secret, {});
      expect(legacy.status).toBe(403);
      const library = await invoke('list-library', 'list_dir', { path: '.', root: 'library' });
      expect(library.json).toMatchObject({ ok: true, data: { entries: [] } });
      for (const args of [
        { path: 'Library/Keychains/fixture.keychain-db' },
        { path: 'Keychains/fixture.keychain-db', root: 'library' },
        { path: 'fixture.keychain-db', root: 'keychains' },
        { path: 'credential-link.txt' },
      ]) {
        expect((await invoke(`private-${reserved + 1}`, 'read_file', args)).json).toMatchObject({ ok: false, error: 'workspace_path_denied' });
      }
      expect((await invoke('list-keychains', 'list_dir', { path: '.', root: 'keychains' })).json)
        .toMatchObject({ ok: false, error: 'workspace_path_denied' });
      const manual = await invoke('read-manual', 'read_file', { path: 'manual.md' });
      const manualVersion = (manual.json.data as { version: string }).version;
      const editManual = await invoke('edit-manual', 'edit_file', { path: 'manual.md', version: manualVersion, oldText: 'Owner', newText: 'Worker' });
      expect(editManual.json).toMatchObject({ ok: false, error: 'workspace_path_denied' });
      expect(readFileSync(join(root, 'manual.md'), 'utf8')).toBe('Owner instructions\n');
      const reads = await invoke('read-current', 'read_file', { path: 'sample.txt' });
      const currentVersion = (reads.json.data as { version: string }).version;
      remainingAuthorizationChecks = 1;
      const restrictedDuringEdit = await invoke('edit-race', 'edit_file', { ...edit, version: currentVersion, oldText: 'two', newText: 'three' });
      expect(restrictedDuringEdit.json).toMatchObject({ ok: false });
      expect(readFileSync(file, 'utf8')).toBe('two\n');
      expect(readdirSync(root).filter((name) => name.startsWith('.pegas-edit-'))).toEqual([]);
      canEdit = false;
      expect((await invoke('edit-read-only', 'edit_file', { ...edit, version: currentVersion, oldText: 'two' })).json)
        .toMatchObject({ ok: false, error: 'workspace_read_only' });
      expect(readFileSync(file, 'utf8')).toBe('two\n');
      expect(readFileSync(join(dir, 'outside.txt'), 'utf8')).toBe('outside fixture\n');
      expect(bridge.getWorkspaceToolReceipt('run-tool', 'edit-read-only')).toMatchObject({ ok: false });
      expect(bridge.getWorkspaceToolReceipt('run-tool', 'edit-1')).toMatchObject({
        toolName: 'edit_file', argsPreview: 'sample.txt', ok: true, outputPreview: 'Edited sample.txt.',
      });
      tasks.finishRun('run-tool', 'waiting_approval', null, null);
      expect((await invoke('read-paused', 'read_file', { path: 'sample.txt' })).status).toBe(409);
    } finally {
      await bridge.close();
      tx.close();
    }
  });
  it('keeps the configured parent directory permissions unchanged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-bridge-dir-'));
    tempDirs.push(dir);
    const parent = join(dir, 'existing');
    mkdirSync(parent);
    chmodSync(parent, 0o750);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const masker = new PrivacyMasker();
    const bridge = new LocalBridgeServer(join(parent, 'bridge.sock'), dir, new MemoryRepository(tx, masker), new TaskRepository(tx, masker));
    try {
      await bridge.start();
      expect(statSync(parent).mode & 0o777).toBe(0o750);
      expect(statSync(join(parent, 'bridge.sock')).mode & 0o777).toBe(0o600);
      await bridge.close();
      const occupied = join(parent, 'bridge.sock');
      writeFileSync(occupied, 'existing workspace file');
      await expect(bridge.start()).rejects.toThrow('is not a socket');
      expect(readFileSync(occupied, 'utf8')).toBe('existing workspace file');
    } finally {
      await bridge.close();
      tx.close();
    }
  });

  it('keeps worker handback within the assigned project and sends other projects to confirmation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-handback-project-'));
    tempDirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const source = makeTask({ id: 'source-task', projectId: 'proj-a', status: 'running' });
    const deps = { projects, tasks, sse: new SseHub() };
    try {
      projects.upsert(makeProject('proj-a', 'Project Alpha', join(dir, 'alpha')));
      projects.upsert(makeProject('proj-b', 'Project Beta', join(dir, 'beta')));
      tasks.insertTask(source);
      const input = { taskId: source.id, reason: 'Different delivery', sourceChannel: 'web' as const };
      const other = await executeWorkerHandback(deps, { ...input, message: '帮我更新 Project Beta 的文档' }, source.activeRunId!);
      expect(other).toMatchObject({ route: 'chat', newTask: null, reply: expect.stringContaining('确认') });
      expect(tasks.listTasks()).toHaveLength(1);
      const own = await executeWorkerHandback(deps, { ...input, message: '帮我更新当前项目的文档' }, source.activeRunId!);
      expect(own).toMatchObject({ route: 'task', newTask: { projectId: 'proj-a', upstreamTaskIds: [source.id] } });
    } finally {
      tx.close();
    }
  });

});
