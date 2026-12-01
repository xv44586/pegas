import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalBridgeServer, isStaleSocketError } from '../server/src/bridge/local-bridge.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { MockExecutorAdapter } from '../server/src/executor/adapters/mock-adapter.js';
import { PortAllocator } from '../server/src/executor/port-allocator.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function unixPost(socketPath: string, path: string, secret: string, body: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath, path, method: 'POST', headers: { 'content-type': 'application/json', 'x-pegas-cap': secret } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf-8')) }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

describe('PortAllocator, ExecutorRegistry & LocalBridgeServer', () => {
  it('allocates unique port pairs and releases cleanly', () => {
    const pa = new PortAllocator(3500, 3503);
    const pair1 = pa.allocatePair();
    const pair2 = pa.allocatePair();
    expect(pair1.api).not.toBe(pair2.api);
    expect(() => pa.allocatePair()).toThrow('exhausted');
    pair1.release();
    const pair3 = pa.allocatePair();
    expect(pair3.api).toBe(pair1.api);
  });

  it('streams events through pluggable ExecutorRegistry without backend leakage', async () => {
    const reg = new ExecutorRegistry();
    reg.register(new MockExecutorAdapter());
    expect(await reg.anyHealthy()).toBe(true);
    const handle = await reg.get('mock').startRun({
      runId: 'r1',
      taskId: 't1',
      workingDirectory: '/tmp',
      allocatedPorts: { api: 3100, web: 3101 },
      capabilityFilePath: '/tmp/cap.json',
      context: {
        userPreferences: '',
        projectSummary: null,
        nativeInstructionHints: [],
        secondaryReadOnlyPaths: [],
        taskBrief: 'hi',
        attachments: [],
        upstreamDeliveries: [],
        tokenBreakdown: { userPreferences: 0, projectSummary: 0, taskBrief: 1, upstreamDeliveries: 0, total: 1 },
      },
      resumeSessionRef: null,
      allowedConnectionIds: [],
      managedToolsPath: '/tmp/tools',
      budgetLimits: { maxUsd: 1.5, maxToolSteps: 30 },
    });
    const types: string[] = [];
    for await (const ev of handle.events()) types.push(ev.type);
    expect(types).toContain('completed');
    expect(types).toContain('usage');
  });

  it('enforces capability auth over Unix Domain Socket and revokes on run end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-v2-bridge-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const memories = new MemoryRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const sock = join(dir, 'bridge.sock');
    const bridge = new LocalBridgeServer(sock, dir, memories, tasks);
    await bridge.start();

    const capFile = bridge.issueCapability('run-9', null);
    const cap = JSON.parse(readFileSync(capFile, 'utf-8')) as { secret: string };

    const unauth = await unixPost(sock, '/bridge/search-memory', 'wrong-secret', { query: 'test' });
    expect(unauth.status).toBe(401);

    const ok = await unixPost(sock, '/bridge/search-memory', cap.secret, { query: 'test' });
    expect(ok.status).toBe(200);
    expect(ok.json.items).toEqual([]);

    bridge.revokeCapability('run-9');
    expect(existsSync(capFile)).toBe(false);
    const afterRevoke = await unixPost(sock, '/bridge/search-memory', cap.secret, { query: 'test' });
    expect(afterRevoke.status).toBe(401);

    await bridge.close();
    tx.close();
  });

  it('refuses a second Local Bridge owner without unlinking the active socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-v2-bridge-owner-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const memories = new MemoryRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const sock = join(dir, 'bridge.sock');
    const first = new LocalBridgeServer(sock, dir, memories, tasks);
    const second = new LocalBridgeServer(sock, dir, memories, tasks);

    await first.start();
    await expect(second.start()).rejects.toThrow('already owns Local Bridge socket');
    expect(existsSync(sock)).toBe(true);
    expect((await unixPost(sock, '/bridge/search-memory', 'invalid', { query: 'still alive' })).status).toBe(401);

    await first.close();
    tx.close();
  });

  it('treats only ECONNREFUSED and ENOENT as stale sockets (fail-closed on EPERM/EACCES/ETIMEDOUT)', () => {
    expect(isStaleSocketError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isStaleSocketError(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe(true);
    expect(isStaleSocketError(Object.assign(new Error('eperm'), { code: 'EPERM' }))).toBe(false);
    expect(isStaleSocketError(Object.assign(new Error('eacces'), { code: 'EACCES' }))).toBe(false);
    expect(isStaleSocketError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))).toBe(false);
  });
});
