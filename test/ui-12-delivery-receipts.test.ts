import { createRequire } from 'node:module';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { describe, expect, it } from 'vitest';
import { ConversationFeedItem } from '../web/src/components/studio/ConversationFeedItem.js';
import { selectFocusApproval, TaskFocusStatusBanner } from '../web/src/components/studio/TaskFocusStatusBanner.js';
import { readCurrentRunResult } from '../web/src/components/studio/CurrentRunResult.js';
import { buildConversationFeed, deliveryReceiptText } from '../web/src/components/studio/conversation-feed.js';
import type { TaskDetailPayload } from '../web/src/api/client.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');

function delivery(runId: string, content: string, createdAt: string): TimelineEvent {
  return {
    id: 'delivery:' + runId, kind: 'delivery_card', taskId: 'task-outside-recent', runId, content, createdAt,
    sourceChannel: 'web', externalMessageId: null, steerConsumedByRunId: null, metadata: { title: '配送规则' },
  };
}

describe('V3 conversation delivery receipts', () => {
  it('keeps the persisted receipt for each delivery without stacking the legacy rerun report', () => {
    const events = [
      delivery('run-first', '第一轮结果', '2026-12-04T12:00:00Z'),
      delivery('run-retry', '第二轮结果', '2026-12-04T12:01:00Z'),
    ];
    expect(buildConversationFeed(events, [], true).feed).toHaveLength(2);
    expect(buildConversationFeed(events, []).feed).toHaveLength(1);
  });

  it('renders a single short link using the stored task title even when the task is outside the recent list', () => {
    const event = delivery(
      'run-check',
      '## 结论\n\n项目检查通过。\n\n报告中保留的实现细节与产物。',
      '2026-12-04T12:00:00Z',
    );
    const model = buildConversationFeed([event], [], true);
    const mark = renderToStaticMarkup(createElement(ConversationFeedItem, {
      ...model,
      item: model.feed[0]!,
      idx: 0,
      itemKey: 'ev:' + event.id,
      tasks: [],
      livenessByTask: {},
      highlighted: false,
      routingV3: true,
      projectName: () => undefined,
      onJumpToKey: () => undefined,
      onOpenTask: () => undefined,
      onOpenDelivery: () => undefined,
      onSteerTask: () => undefined,
      onConvertToTask: () => undefined,
      onRefresh: () => undefined,
    }));
    expect(mark.match(/<a /g)).toHaveLength(1);
    expect(mark).toContain('href="?task=task-outside-recent&amp;delivery=delivery%3Arun-check"');
    expect(mark).toContain('配送规则');
    expect(mark).toContain('项目检查通过。');
    expect(mark).not.toContain('实现细节');
    expect(mark).not.toContain('重跑');
  });

  it('bounds the summary when the delivered report starts with a long paragraph', () => {
    const event = delivery('run-long', '甲'.repeat(150), '2026-12-04T12:00:00Z');
    expect(deliveryReceiptText(event).summary).toBe('甲'.repeat(96) + '…');
  });

  it('summarizes partial delivery without carrying embedded reports, images or link targets', () => {
    const event = delivery('run-partial', [
      '```txt',
      'debug log must stay in the report',
      '```',
      '',
      '![诊断图](private-image.png)',
      '',
      '[两项已检查](private-report.html)',
    ].join('\n'), '2026-12-04T12:00:00Z');
    expect(deliveryReceiptText({ ...event, metadata: { ...event.metadata, partial: true } })).toEqual({
      title: '配送规则',
      summary: '两项已检查',
      partial: true,
    });
  });

  it('offers the focus-page retry only for a current failed Run', () => {
    const task: Task = {
      id: 'task-one', projectId: null, title: '配送规则', intent: '复验', clarifiedGoal: null,
      workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
      executorId: 'pi', status: 'failed', mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
      activeRunId: 'run-current', createdAt: '', updatedAt: '',
    };
    const render = (candidate: Task, retryRunId: string | null, cuaReview?: TaskDetailPayload['cuaReview']) =>
      renderToStaticMarkup(createElement(TaskFocusStatusBanner, {
      task: candidate, turnCount: 2, headline: '项目检查失败', archived: false, isRunning: false,
      recovery: { retryRunId, cuaReview },
      onRevise: () => undefined,
      taskApproval: null, onRefresh: () => undefined,
    }));
    expect(render(task, 'run-current')).toContain('重试本轮');
    expect(render(task, 'run-earlier')).not.toContain('重试本轮');
    expect(render(task, null)).toContain('补充指令后重试');
    expect(render({ ...task, status: 'waiting_approval' }, 'run-current')).not.toContain('重试本轮');
    const pending = render(task, 'run-current', { runId: 'run-current', reviewed: false });
    expect(pending).toContain('操作待核对');
    expect(pending).toContain('结束核对');
    expect(pending).not.toContain('重试本轮');
    expect(render(task, 'run-current', { runId: 'run-current', reviewed: true })).toContain('重试本轮');
  });

  it('only exposes the project check and Diff attributed to the currently focused Run', () => {
    const oldDiff = { id: 'diff-old', runId: 'run-old', kind: 'diff', title: '旧报告',
      filePath: 'old.diff', mimeType: 'text/plain', createdAt: '',
      diff: { files: [], lines: ['old'], truncated: false, commits: [] } };
    const currentDiff = { ...oldDiff, id: 'diff-current', runId: 'run-current', title: '本轮报告' };
    const detail: TaskDetailPayload = {
      task: {} as Task, runs: [], events: [],
      artifacts: [oldDiff, currentDiff],
      audit: [
        { id: 1, runId: 'run-old', entryType: 'project_check', summary: '检查通过', createdAt: '' },
        { id: 2, runId: 'run-current', entryType: 'project_check', summary: '检查失败', createdAt: '',
          detailJson: JSON.stringify({ status: 'failed', outputPreview: 'PASS inputs\nFAIL unexpected total' }) },
      ],
    };
    expect(readCurrentRunResult(detail, 'run-awaiting-approval')).toBeNull();
    expect(readCurrentRunResult(detail, 'run-current')).toEqual({
      check: '检查失败', failedCheck: 'FAIL unexpected total', output: 'PASS inputs\nFAIL unexpected total',
      diffs: [currentDiff],
    });
  });
  it('keeps decisions tied to the current Run while an earlier delivery is selected', () => {
    const task = { id: 'task-one', status: 'waiting_approval', activeRunId: 'run-current' } as Task;
    const old = { id: 'old', taskId: task.id, runId: 'run-old', actionKind: 'file_write', summary: '旧审批', payloadPreview: '' };
    const current = { ...old, id: 'current', runId: task.activeRunId, summary: '当前审批' };
    expect(selectFocusApproval(task, [old, current], true)).toBe(current);
    expect(selectFocusApproval(task, [old], true)).toBeNull();
    expect(selectFocusApproval({ ...task, status: 'completed' }, [current], true)).toBeNull();
  });
});
