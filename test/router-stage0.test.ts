import { describe, expect, it } from 'vitest';
import { RouterDecisionSchema, type Project, type Task } from '../packages/contracts/src/index.js';
import { runStage0Router } from '../server/src/domain/router.js';

const now = '2026-11-28T15:00:00Z';
const projects: Project[] = [
  {
    id: 'proj-toy',
    name: '智能玩具服务端',
    description: 'Toy backend',
    workspacePaths: [],
    worktreeBootstrapCmd: null,
    defaultExecutor: 'mock',
    mergePolicy: 'manual',
    allowedConnectionIds: [],
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  },
];

const tasks: Task[] = [
  {
    id: 'task-101',
    projectId: 'proj-toy',
    title: '新增设备心跳 WebSocket 接口',
    intent: '新增心跳接口',
    clarifiedGoal: null,
    workspaceMode: { kind: 'none' },
    executorId: 'mock',
    status: 'running',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: null,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'task-104',
    projectId: 'proj-toy',
    title: '降低端到端语音延迟',
    intent: '优化延迟',
    clarifiedGoal: null,
    workspaceMode: { kind: 'none' },
    executorId: 'mock',
    status: 'clarifying',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: null,
    createdAt: now,
    updatedAt: now,
  },
];

describe('Pure Router Stage 0 & Contracts', () => {
  it('handles /tasks and /stop deterministically with 0 tokens', () => {
    expect(runStage0Router({ text: '/tasks' }, projects, tasks).decision).toMatchObject({
      action: 'manage_meta',
      operation: 'list_active_tasks',
    });
    expect(runStage0Router({ text: '/stop' }, projects, tasks).decision).toMatchObject({
      action: 'manage_meta',
      operation: 'stop_all',
    });
  });

  it('routes Telegram replyToTaskId and #task one-shot mentions to steer or answer_clarification', () => {
    const replyRunning = runStage0Router({ text: '超时改 10 秒', replyToTaskId: 'task-101' }, projects, tasks);
    expect(replyRunning.handled).toBe(true);
    expect(replyRunning.decision).toMatchObject({ action: 'continue_task', taskId: 'task-101', subAction: 'steer_running' });

    const hashClarify = runStage0Router({ text: '#语音延迟 目标 600ms 以内' }, projects, tasks);
    expect(hashClarify.handled).toBe(true);
    expect(hashClarify.decision).toMatchObject({ action: 'continue_task', taskId: 'task-104', subAction: 'answer_clarification' });
  });

  it('extracts one-shot @project hint without hijacking Stage 1 decision', () => {
    const res = runStage0Router({ text: '@智能玩具服务端 补一个健康检查接口' }, projects, tasks);
    expect(res.handled).toBe(false);
    expect(res.explicitProjectId).toBe('proj-toy');
  });

  it('requires a unique task binding before choosing a target', () => {
    const mixed = { text: '#task-104 补充测试', explicitTaskId: 'task-101' };
    expect(() => runStage0Router(mixed, projects, tasks)).toThrow(expect.objectContaining({ code: 'task_target_conflict' }));
    expect(() => runStage0Router({ text: '补充测试', explicitTaskId: 'task-101', replyToTaskId: 'task-104' }, projects, tasks))
      .toThrow(expect.objectContaining({ code: 'task_target_conflict' }));

    const sameTitle = { ...tasks[0]!, id: 'task-202' };
    for (const candidates of [[sameTitle, ...tasks], [...tasks, sameTitle]]) {
      expect(() => runStage0Router({ text: '#心跳 补充测试' }, projects, candidates))
        .toThrow(expect.objectContaining({ code: 'task_target_ambiguous' }));
    }
  });

  it('fails a stale task reference and retains ordinary non-task hashtags', () => {
    expect(() => runStage0Router({ text: '#task-999 补充测试' }, projects, tasks))
      .toThrow(expect.objectContaining({ code: 'task_target_missing' }));
    expect(runStage0Router({ text: '写一篇 #开发 日志' }, projects, tasks).handled).toBe(false);
    expect(runStage0Router({ text: '读取 https://example.test/manual#task-setup' }, projects, tasks).handled).toBe(false);
    expect(runStage0Router({ text: '基于 #task-101（新增设备心跳）衍生跟进：补测试' }, projects, tasks).decision)
      .toMatchObject({ action: 'continue_task', taskId: 'task-101' });
  });

  it('enforces Pure Router Zod schema variants and rejects out-of-range confidence', () => {
    expect(RouterDecisionSchema.safeParse({ action: 'route_to_chat', confidence: 0.9 }).success).toBe(true);
    expect(RouterDecisionSchema.safeParse({
      action: 'continue_task',
      taskId: 'task-101',
      subAction: 'reopen_unmerged',
      instruction: '边框调亮一点',
      confidence: 0.95,
    }).success).toBe(true);
    expect(RouterDecisionSchema.safeParse({ action: 'route_to_chat', confidence: 1.5 }).success).toBe(false);
  });
});
