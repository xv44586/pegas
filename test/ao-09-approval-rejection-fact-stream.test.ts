import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ResolvedApproval, Run, Task, TimelineEvent } from '@pegas/contracts';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { WorkspaceToolSession, type WorkspaceToolScope } from '../server/src/bridge/workspace-tools.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import type { ExecutorEvent } from '../server/src/executor/adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { parkWorkspaceEdit } from '../server/src/executor/workspace-approval.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { AlwaysOnRepository } from '../server/src/storage/repositories/always-on-repo.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';
import type { TaskDetailPayload } from '../web/src/api/client.js';
import { FocusTurnCard, ResolvedApprovalItem } from '../web/src/components/studio/FocusTurnCard.js';
import { buildTaskTurns } from '../web/src/components/studio/turn-aggregator.js';
import { buildRejectionSegments } from '../web/src/components/studio/turn-rejection-segments.js';

describe('AO-09 / UI-12 approval rejection fact stream', () => {
  it('persists intermediate progress_note before approval_needed without duplicating run_delta', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-appr-note-')));
    const config = loadConfig({ PEGAS_HOME: join(home, 'data'), PEGAS_API_TOKEN: randomUUID() });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const projects = new ProjectRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();

    const broadcasted: Array<Record<string, unknown>> = [];
    const origBroadcast = sse.broadcast.bind(sse);
    vi.spyOn(sse, 'broadcast').mockImplementation((msg) => {
      broadcasted.push(msg as unknown as Record<string, unknown>);
      origBroadcast(msg);
    });

    executors.register({
      id: 'pi',
      async healthCheck() { return { ok: true }; },
      async startRun() {
        return {
          pgid: null,
          async *events(): AsyncIterable<ExecutorEvent> {
            yield { type: 'text_delta', text: '我先准备修改文案，然后运行检查。' };
            yield { type: 'progress_note', text: '我先准备修改文案，然后运行检查。' };
            yield {
              type: 'approval_needed',
              approvalId: 'apr-pre-output',
              actionKind: 'system_change',
              summary: '执行命令「pnpm test」需要批准。',
              payloadPreview: 'pnpm test',
            };
          },
          async steer() {},
          async resolveApproval() {},
          async cancel() {},
        };
      },
    });

    const now = new Date().toISOString();
    const task: Task = {
      id: 'task-progress-note', title: 'Discuss label', intent: '不能增加一个label 来标识', clarifiedGoal: null,
      projectId: null, executorId: 'pi', status: 'queued', activeRunId: 'run-1', workspaceMode: { kind: 'none' },
      mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now,
    };
    tasks.insertTask(task);
    const manager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });

    try {
      await manager.startRun(task, 'run-1', task.intent);
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('waiting_approval'));
      const notes = tasks.listAuditByTask(task.id).filter((row) => row.entryType === 'progress_note');
      expect(notes).toHaveLength(1);
      expect(notes[0]?.runId).toBe('run-1');
      expect(notes[0]?.summary).toContain('我先准备修改文案，然后运行检查。');

      const deltas = broadcasted.filter((ev) => ev.type === 'run_delta');
      expect(deltas).toHaveLength(1);
      expect(broadcasted.some((ev) => ev.type === 'run_progress_note')).toBe(true);
    } finally {
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('persists rejection note as a timeline user_message and exposes resolutionNote in task detail approvalHistory', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'pegas-appr-reject-')));
    const config = loadConfig({ PEGAS_HOME: join(home, 'data'), PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: randomUUID() });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const projects = new ProjectRepository(tx);
    const alwaysOn = new AlwaysOnRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();

    const broadcasted: Array<Record<string, unknown>> = [];
    const origBroadcast = sse.broadcast.bind(sse);
    vi.spyOn(sse, 'broadcast').mockImplementation((msg) => {
      broadcasted.push(msg as unknown as Record<string, unknown>);
      origBroadcast(msg);
    });

    const parkedRunId = 'run-parked-reject';
    const now = new Date().toISOString();
    const task: Task = {
      id: 'task-reject-note', title: 'Plan discussion', intent: '不能增加一个label 来标识', clarifiedGoal: null,
      projectId: null, executorId: 'pi', status: 'queued', activeRunId: parkedRunId, workspaceMode: { kind: 'none' },
      mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now,
    };
    tasks.insertTask(task);
    tasks.writeAheadQueuedRun(task, parkedRunId);
    tasks.claimQueuedRun(task.id, parkedRunId);

    const oldContent = 'old copy\n';
    const target = join(home, 'copy.txt');
    writeFileSync(target, oldContent);
    const version = createHash('sha256').update(oldContent).digest('hex');

    const scope: WorkspaceToolScope = {
      authorize: () => ({ root: home, canEdit: true }),
      authorizeExternal: () => home,
      reserve() {},
      abortPark: vi.fn(),
      parkEdit: (operation) => parkWorkspaceEdit({ ops, tasks, sse, alwaysOn, artifactsDir: config.artifactsDir }, task, parkedRunId, operation, vi.fn()),
    };
    const session = new WorkspaceToolSession(scope);
    expect(session.run({ callId: 'read', tool: 'read_file', args: { root: 'registered', path: 'copy.txt' } })).toMatchObject({ ok: true });
    session.run({ callId: 'edit', tool: 'edit_file', args: { root: 'registered', path: 'copy.txt', version, oldText: oldContent, newText: 'new copy\n' } });

    const manager = new RunManager({
      stores: { projects, tasks, ops },
      runtime: { config, executors },
      control: { sse },
    });
    vi.spyOn(manager, 'startRun').mockResolvedValue(undefined);
    const { server } = createApiServer({ config, tx, tasks, projects, ops, executors, sse, alwaysOn, runManager: manager });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };

      const approvalsRes = await fetch(`${base}/v1/approvals`, { headers });
      const { approvals } = await approvalsRes.json() as { approvals: Array<{ id: string }> };
      expect(approvals).toHaveLength(1);
      const approvalId = approvals[0]!.id;

      const reason = '我们只是在讨论方案，不要改代码';
      const resolveRes = await fetch(`${base}/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'rejected', note: reason }),
      });
      expect(resolveRes.status).toBe(200);
      const resolvedBody = await resolveRes.json() as { resumedRunId: string | null };
      expect(resolvedBody.resumedRunId).toBeTruthy();

      const detailRes = await fetch(`${base}/v1/tasks/${encodeURIComponent(task.id)}`, { headers });
      expect(detailRes.status).toBe(200);
      const detail = await detailRes.json() as TaskDetailPayload;

      expect(detail.approvalHistory).toEqual([
        expect.objectContaining({
          id: approvalId,
          runId: parkedRunId,
          status: 'rejected',
          resolutionNote: reason,
        }),
      ]);

      const rejectionEvent = detail.events.find(
        (ev) => ev.kind === 'user_message' && ev.metadata.approvalRejectionId === approvalId,
      );
      expect(rejectionEvent).toMatchObject({
        taskId: task.id,
        runId: resolvedBody.resumedRunId,
        turnId: parkedRunId,
        content: reason,
        metadata: {
          approvalRejectionId: approvalId,
          approvalRejectionForRunId: parkedRunId,
          approvalRejectionRunId: resolvedBody.resumedRunId,
        },
      });

      expect(tasks.listPendingFollowUps(task.id)).toHaveLength(0);
      expect(broadcasted.some((ev) => ev.type === 'timeline_updated' && ev.eventId === rejectionEvent?.id)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('renders previous run output, rejection decision, user rejection message, and resumed reply in chronological order', () => {
    const task: Task = {
      id: 'task-ui-1', projectId: null, title: '方案讨论', intent: '不能增加一个label 来标识，乐观标签', clarifiedGoal: null,
      workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard', executorId: 'pi',
      status: 'completed', mergedAt: null, reopenedCount: 2, upstreamTaskIds: [], activeRunId: 'run-3',
      createdAt: '2026-12-06T13:02:00.000Z', updatedAt: '2026-12-06T13:04:00.000Z',
    };
    const runs: Run[] = [
      {
        id: 'run-1', taskId: task.id, turnId: 'run-1', executorId: 'pi', executionMode: 'standard', status: 'waiting_approval',
        parentRunId: null, triggerKind: 'initial', triggerInstruction: '不能增加一个label 来标识，乐观标签',
        pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: '修改「copy.ts」需要批准。', errorMessage: null,
        startedAt: '2026-12-06T13:02:01.000Z', finishedAt: '2026-12-06T13:02:30.000Z', createdAt: '2026-12-06T13:02:00.000Z',
      },
      {
        id: 'run-2', taskId: task.id, turnId: 'run-1', executorId: 'pi', executionMode: 'standard', status: 'waiting_approval',
        parentRunId: 'run-1', triggerKind: 'resume_child', triggerInstruction: '修改「copy.ts」需要批准。',
        pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: '执行命令「pnpm check」需要批准。', errorMessage: null,
        startedAt: '2026-12-06T13:02:35.000Z', finishedAt: '2026-12-06T13:03:00.000Z', createdAt: '2026-12-06T13:02:34.000Z',
      },
      {
        id: 'run-3', taskId: task.id, turnId: 'run-1', executorId: 'pi', executionMode: 'standard', status: 'succeeded',
        parentRunId: 'run-2', triggerKind: 'resume_child', triggerInstruction: '我们只是在讨论方案，不要改代码',
        pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
        executorSessionRef: null, contextSnapshotPath: null, summary: '抱歉，我把方案讨论误当成了实施请求，后续只讨论方案。', errorMessage: null,
        startedAt: '2026-12-06T13:03:10.000Z', finishedAt: '2026-12-06T13:03:40.000Z', createdAt: '2026-12-06T13:03:09.000Z',
      },
    ];
    const events: TimelineEvent[] = [
      {
        id: 'ev-user-1', taskId: task.id, runId: 'run-1', turnId: 'run-1', sourceChannel: 'web', externalMessageId: null,
        kind: 'user_message', content: '不能增加一个label 来标识，乐观标签', steerConsumedByRunId: null,
        metadata: {}, createdAt: '2026-12-06T13:02:00.000Z',
      },
      {
        id: 'ev-reject-1', taskId: task.id, runId: 'run-3', turnId: 'run-1', sourceChannel: 'web', externalMessageId: null,
        kind: 'user_message', content: '我们只是在讨论方案，不要改代码', steerConsumedByRunId: null,
        metadata: { approvalRejectionId: 'apr-2', approvalRejectionForRunId: 'run-2', approvalRejectionRunId: 'run-3' },
        createdAt: '2026-12-06T13:03:08.000Z',
      },
    ];
    const approvalHistory: ResolvedApproval[] = [
      { id: 'apr-1', runId: 'run-1', summary: '修改「copy.ts」需要批准。', status: 'approved', resolutionNote: null, resolvedAt: '2026-12-06T13:02:33.000Z' },
      { id: 'apr-2', runId: 'run-2', summary: '执行命令「pnpm check」需要批准。', status: 'rejected', resolutionNote: '我们只是在讨论方案，不要改代码', resolvedAt: '2026-12-06T13:03:08.000Z' },
    ];
    const detail: TaskDetailPayload = {
      task,
      runs,
      events,
      artifacts: [],
      approvalHistory,
      audit: [
        {
          id: 1, runId: 'run-2', entryType: 'progress_note',
          summary: '我已完成文案修改，接下来运行检查验证。',
          detailJson: JSON.stringify({ text: '我已完成文案修改，接下来运行检查验证。' }),
          createdAt: '2026-12-06T13:02:55.000Z',
        },
      ],
    };

    const turns = buildTaskTurns(task, detail);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.userText).toBe('不能增加一个label 来标识，乐观标签');
    expect(turn.followUpMessages).toEqual([
      expect.objectContaining({ id: 'ev-reject-1', status: 'approval_rejected', content: '我们只是在讨论方案，不要改代码' }),
    ]);

    const split = buildRejectionSegments(turn, approvalHistory, []);
    expect(split?.segments).toHaveLength(2);
    expect(split?.segments[0]?.notes.map((n) => n.text)).toEqual(['我已完成文案修改，接下来运行检查验证。']);
    expect(split?.segments[0]?.rejectionMessage?.content).toBe('我们只是在讨论方案，不要改代码');
    expect(split?.segments[1]?.isFinal).toBe(true);
    expect(split?.remainingFollowUps).toHaveLength(0);

    const html = renderToStaticMarkup(createElement(FocusTurnCard, { taskId: task.id, turn, approvalHistory }));
    const idxPrompt = html.indexOf('不能增加一个label 来标识，乐观标签');
    const idxPrevOutput = html.indexOf('我已完成文案修改，接下来运行检查验证。');
    const idxRejected = html.indexOf('已拒绝');
    const idxRejectMsg = html.indexOf('我们只是在讨论方案，不要改代码');
    const idxResumedReply = html.indexOf('抱歉，我把方案讨论误当成了实施请求，后续只讨论方案。');

    expect(idxPrompt).toBeGreaterThan(-1);
    expect(idxPrevOutput).toBeGreaterThan(idxPrompt);
    expect(idxRejected).toBeGreaterThan(idxPrevOutput);
    expect(idxRejectMsg).toBeGreaterThan(idxRejected);
    expect(idxResumedReply).toBeGreaterThan(idxRejectMsg);
    expect(html).toContain('附理由拒绝');

    // Historical fallback: even without a timeline user_message, resolutionNote still appears via approvalHistory.
    const legacyDetail: TaskDetailPayload = { ...detail, events: [events[0]!] };
    const legacyTurn = buildTaskTurns(task, legacyDetail)[0]!;
    const legacySplit = buildRejectionSegments(legacyTurn, approvalHistory, []);
    expect(legacySplit?.segments[0]?.rejectionMessage?.content).toBe('我们只是在讨论方案，不要改代码');

    // Standalone ResolvedApprovalItem renders resolutionNote.
    const itemHtml = renderToStaticMarkup(createElement(ResolvedApprovalItem, { decision: approvalHistory[1]! }));
    expect(itemHtml).toContain('我们只是在讨论方案，不要改代码');
  });
});
