import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryService } from '../server/src/domain/memory-service.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { executeBuiltinTool } from '../server/src/executor/builtin-tools.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { MemoryRepository } from '../server/src/storage/repositories/memory-repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Built-in Agent Local Tools (FS, Shell, Memory, Schedule)', () => {
  it('executes write_file, read_file, edit_file, run_shell, memory_save/search, and schedule_reminder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-tools-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    const memories = new MemoryRepository(tx);
    const memoryService = new MemoryService(memories, new PrivacyMasker(), join(dir, 'memory'), join(dir, 'projects'));
    const ctx = { cwd: dir, taskId: null, projectId: null, memories, memoryService, tx };

    const w = await executeBuiltinTool('write_file', { path: 'hello.txt', content: 'line1\nline2' }, ctx);
    expect(w.ok).toBe(true);

    const r = await executeBuiltinTool('read_file', { path: 'hello.txt' }, ctx);
    expect(r.ok).toBe(true);
    expect(r.output).toContain('1: line1');

    const e = await executeBuiltinTool('edit_file', { path: 'hello.txt', oldText: 'line2', newText: 'line2-edited' }, ctx);
    expect(e.ok).toBe(true);
    expect(readFileSync(join(dir, 'hello.txt'), 'utf-8')).toContain('line2-edited');

    const sh = await executeBuiltinTool('run_shell', { command: 'echo pegas-ok' }, ctx);
    expect(sh.ok).toBe(true);
    expect(sh.output).toContain('pegas-ok');

    const ms = await executeBuiltinTool('memory_save', { content: '默认使用 pnpm 跑测试', category: 'preference' }, ctx);
    expect(ms.ok).toBe(true);
    expect(memories.searchActive('pnpm', null)).toEqual([]);
    const candidate = memories.listByStatus('user', null, 'candidate')[0]!;
    expect(candidate.sourceType).toBe('model_inferred');
    expect(memoryService.confirmCandidate(candidate.id).ok).toBe(true);

    const mf = await executeBuiltinTool('memory_search', { query: 'pnpm' }, ctx);
    expect(mf.ok).toBe(true);
    expect(mf.output).toContain('pnpm');

    const sc = await executeBuiltinTool('schedule_reminder', { title: '晚间复盘', cronOrRunAt: '2026-12-01T21:00:00Z', prompt: '汇报今日进展' }, ctx);
    expect(sc.ok).toBe(true);
    expect(sc.output).toContain('晚间复盘');
    tx.close();
  });
});
