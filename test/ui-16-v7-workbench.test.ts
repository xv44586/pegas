import { deriveTaskUiState, type Task, type TaskUiContext, type TimelineEvent } from '../packages/contracts/src/index.js';
import { describe, expect, it } from 'vitest';
import { indexConversationAnchors } from '../web/src/components/studio/conversation-anchors.js';
import { buildConversationFeed } from '../web/src/components/studio/conversation-feed.js';
import { quickDecisionText } from '../web/src/components/studio/PendingTaskBar.js';

const task = { id: 't', activeRunId: 'r', status: 'running', title: '事项', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() } as Task;
const snap = { taskId: 't', runId: 'r', health: 'stalled' } as const;
describe('V7 current Run projection', () => {
  it.each([
    ['running', {}, 'running'], ['running', { liveness: snap }, 'stalled'],
    ['running', { liveness: { ...snap, health: 'quiet' } }, 'quiet'],
    ['running', { liveness: { ...snap, runId: 'old' } }, 'running'],
    ['running', { liveness: { ...snap, taskId: 'other' } }, 'running'],
    ['queued', { emergency: { phase: 'running' } }, 'queued'],
    ['queued', { emergency: { phase: 'stopping' } }, 'paused'],
    ['queued', { emergency: { phase: 'stop_failed' } }, 'paused'],
    ['queued', { emergency: { phase: 'stopped' } }, 'paused'],
    ['waiting_approval', {}, 'approval'], ['clarifying', {}, 'clarification'],
    ['waiting_continue', {}, 'budget'], ['completed', { liveness: snap }, 'completed'],
    ['cancelled', {}, 'cancelled'], ['failed', {}, 'failure'],
  ] satisfies Array<[Task['status'], TaskUiContext, string]>)('%s %j maps to %s', (status, context, reason) => {
    expect(deriveTaskUiState({ ...task, status }, context).reason).toBe(reason);
  });
  it('requires evidence for the same failed run', () => {
    expect(deriveTaskUiState({ ...task, status: 'failed', interruptedRunId: 'old' }).state).toBe('blocked');
    expect(deriveTaskUiState({ ...task, status: 'failed', interruptedRunId: 'r' }).state).toBe('done');
  });
});

const approval = { id: 'run-command:a', taskId: 't', runId: 'r', actionKind: 'system_change',
  summary: '运行命令', payloadPreview: JSON.stringify({ tool: 'run_command', cwd: '/fixture/work', command: 'git status' }), payloadDigest: 'locked' };
it('limits inline decisions to a locked and inspectable operation', () => {
  expect(quickDecisionText(approval)).toBe('/fixture/work · git status');
  expect(quickDecisionText({ ...approval, operationTool: 'run_command' })).toBe('/fixture/work · git status');
  for (const patch of [{ id: 'workspace-edit:a' }, { id: 'project-command:a' }, { id: 'mcp-write:a' },
    { actionKind: 'budget_override' }, { approvalLockMissing: true }, { payloadDigest: undefined },
    { payloadPreview: '{}' }, { payloadPreview: JSON.stringify({ tool: 'run_command', command: 'x'.repeat(500), cwd: '/fixture' }) }, { operationTool: 'edit_file' as const }, { taintSource: { serverId: 's', tool: 'read' } }]) {
    expect(quickDecisionText({ ...approval, ...patch })).toBeNull();
  }
});

function event(id: string, kind: TimelineEvent['kind'], runId: string | null, sec: number): TimelineEvent {
  return { id, kind, runId, taskId: runId ? task.id : null, createdAt: new Date(sec * 1000).toISOString(),
    content: id, metadata: {}, sourceChannel: 'web', steerConsumedByRunId: null, externalMessageId: null };
}
it('preserves a long previous run and an adjacent new result independently of current task status', () => {
  const old = event('old', 'user_message', 'old', 1);
  const oldResult = { ...event('old-result', 'assistant_reply', 'old', 4), metadata: { runOutcome: 'stopped' } };
  const current = event('new', 'user_message', 'r', 5);
  const result = event('result', 'delivery_card', 'r', 6);
  const events = [old, event('unrelated', 'user_message', null, 2), oldResult, current, result];
  const index = indexConversationAnchors(buildConversationFeed(events, [task], true).feed, [task]);
  expect(index.anchors.get('user:old')).toEqual({ result: oldResult });
  expect(index.sources.get('ev:old-result')?.message).toBe(old);
  expect(index.anchors.has('user:new')).toBe(false);
  expect(index.sources.has('ev:result')).toBe(false);
});
