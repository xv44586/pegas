import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SseHub } from '../server/src/api/sse-hub.js';
import { publishWorkerDelivery } from '../server/src/domain/conversation-delivery.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';
import {
  auditRowsToActivity,
  formatDurationChinese,
  groupActivityEntries,
  type ActivityEntry,
} from '../web/src/components/studio/run-activity-grouping.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('UI-10 Codex-style Run activity stream & delivery metrics', () => {
  it('groups consecutive tool calls into semantic batches split by progress notes', () => {
    const entries: ActivityEntry[] = [
      { kind: 'tool', id: 't1', runId: 'r1', toolName: 'read_file', category: 'read', argsPreview: 'a.ts', status: 'done' },
      { kind: 'tool', id: 't2', runId: 'r1', toolName: 'read_file', category: 'read', argsPreview: 'b.ts', status: 'done' },
      { kind: 'tool', id: 't3', runId: 'r1', toolName: 'run_shell', category: 'terminal', argsPreview: 'pnpm test', status: 'done' },
      { kind: 'note', id: 'n1', runId: 'r1', text: '源码确认，两边确实都用持久化事件。' },
      { kind: 'tool', id: 't4', runId: 'r1', toolName: 'edit_file', category: 'edit', argsPreview: 'c.ts', status: 'running' },
    ];

    const segments = groupActivityEntries(entries);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({
      kind: 'tool_batch',
      summary: '读取了文件(2) · 运行了命令',
      hasRunning: false,
      hasError: false,
    });
    expect(segments[1]).toEqual({ kind: 'note', id: 'n1', text: '源码确认，两边确实都用持久化事件。' });
    expect(segments[2]).toMatchObject({
      kind: 'tool_batch',
      summary: '编辑了文件',
      hasRunning: true,
    });
  });

  it('formats Chinese elapsed durations cleanly', () => {
    expect(formatDurationChinese(42_000)).toBe('用时 42 秒');
    expect(formatDurationChinese(415_000)).toBe('用时 6 分 55 秒');
    expect(formatDurationChinese(3_720_000)).toBe('用时 1 小时 2 分');
    expect(formatDurationChinese(null)).toBeNull();
  });

  it('persists durationMs and toolCount on delivery_card and reconstructs interleaved audit activity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-ui10-'));
    dirs.push(dir);
    const tx = new TransactionManager(join(dir, 'pegas.sqlite'));
    try {
      const tasks = new TaskRepository(tx, new PrivacyMasker());
      const ops = new OpsRepository(tx);
      const sse = new SseHub();
      const startedAt = new Date(Date.now() - 125_000).toISOString();

      tasks.insertTask({
        id: 'task-act', projectId: null, title: 'Activity Task', intent: 'inspect', clarifiedGoal: 'inspect',
        workspaceMode: { kind: 'none' }, workerProfile: 'coding', executionMode: 'standard',
        executorId: 'dsh', status: 'running', mergedAt: null, reopenedCount: 0,
        upstreamTaskIds: [], activeRunId: 'run-act-1', createdAt: startedAt, updatedAt: startedAt,
      });
      tasks.insertRun({
        id: 'run-act-1', taskId: 'task-act', executorId: 'dsh', executionMode: 'standard', status: 'running',
        pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: null, errorMessage: null,
        startedAt, finishedAt: null, createdAt: startedAt,
      });

      ops.appendAudit({ taskId: 'task-act', runId: 'run-act-1', entryType: 'tool_call', summary: 'read_file server/src/index.ts', detail: { ok: true, outputPreview: 'ok' } });
      ops.appendAudit({ taskId: 'task-act', runId: 'run-act-1', entryType: 'progress_note', summary: '已完成首轮排查', detail: { text: '已完成首轮排查，准备修改代码。' } });
      ops.appendAudit({ taskId: 'task-act', runId: 'run-act-1', entryType: 'tool_call', summary: 'edit_file server/src/index.ts', detail: { ok: true, outputPreview: 'edited' } });

      const finishedAt = publishWorkerDelivery({ tasks, ops, sse }, { taskId: 'task-act', runId: 'run-act-1', markdown: 'DONE | 全部修复完成' });
      expect(finishedAt).toBeTruthy();

      const delivery = tasks.listTimelineEvents(10, 'task-act').find((e) => e.kind === 'delivery_card')!;
      expect(delivery.metadata.toolCount).toBe(2);
      expect(typeof delivery.metadata.durationMs).toBe('number');
      expect(Number(delivery.metadata.durationMs)).toBeGreaterThanOrEqual(120_000);

      const auditRows = tasks.listAuditByTask('task-act', 50);
      const activity = auditRowsToActivity(auditRows, 'run-act-1');
      const grouped = groupActivityEntries(activity);
      expect(grouped.map((g) => g.kind)).toEqual(['tool_batch', 'note', 'tool_batch']);
      expect(grouped[1]).toMatchObject({ kind: 'note', text: '已完成首轮排查，准备修改代码。' });
    } finally {
      tx.close();
    }
  });
});
