import { createRequire } from 'node:module';
import type { Run, Task, TimelineEvent } from '@pegas/contracts';
import { describe, expect, it, vi } from 'vitest';
import { ConversationFeedItem } from '../web/src/components/studio/ConversationFeedItem.js';
import { TaskDetailWorkspace } from '../web/src/components/studio/TaskDetailWorkspace.js';
import { DeliveryVersionCard } from '../web/src/components/studio/ConversationMessageCards.js';
import { TaskFocusView } from '../web/src/components/studio/TaskFocusView.js';
import { WorkspaceEditDecisionCard } from '../web/src/components/studio/WorkspaceEditDecisionCard.js';
import { readFocusRunSummary, selectFocusApproval, TaskFocusStatusBanner } from '../web/src/components/studio/TaskFocusStatusBanner.js';
import { readCurrentRunResult } from '../web/src/components/studio/CurrentRunResult.js';
import { buildTaskTurns } from '../web/src/components/studio/turn-aggregator.js';
import { extractFileDiffLines, TurnArtifactDisclosure } from '../web/src/components/studio/TurnArtifactDisclosure.js';
import { UserMessageBubble } from '../web/src/components/studio/UserMessageBubble.js';
import { buildConversationFeed, deliveryReceiptText, getFeedItemKey, shouldShowSteerReceipt } from '../web/src/components/studio/conversation-feed.js';
import type { TaskArtifactPayload, TaskDetailPayload } from '../web/src/api/client.js';

vi.mock('../web/src/api/live-task-store.js', async (load) => {
  const store = await load<typeof import('../web/src/api/live-task-store.js')>();
  return { ...store, useTaskLiveSlice: (id: string) => store.liveTaskStore.getTaskSlice(id) };
});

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
  it('offers ordinary retry in a failed Pi archive without a builtin switch', () => {
    const task = {
      id: 'task-archive-pi', title: '归档复验', status: 'failed', executorId: 'pi',
      projectId: null, workspaceMode: { kind: 'none' }, activeRunId: 'run-failed', updatedAt: '2026-12-04T12:00:00Z',
    } as Task;
    const markup = renderToStaticMarkup(createElement(TaskDetailWorkspace, {
      task, projects: [], showComposer: false, onClose: () => undefined, onRefresh: () => undefined,
    }));
    expect(markup).toContain('>重跑<');
    expect(markup).not.toContain('>builtin<');
  });
  it('keeps historical revisions navigable without an edit or resend action', () => {
    const previous: TimelineEvent = {
      id: 'original', kind: 'user_message', taskId: null, runId: null,
      content: '原来发送的消息', sourceChannel: 'web', externalMessageId: null, steerConsumedByRunId: null,
      createdAt: '2026-12-04T12:00:00Z', metadata: { supersededByEventId: 'revision' },
    };
    const revision: TimelineEvent = { ...previous, id: 'revision', content: '当时修订后的消息',
      createdAt: '2026-12-04T12:01:00Z', metadata: { editGroupId: previous.id, editVersion: 2 } };
    const model = buildConversationFeed([previous, revision], [], true);
    expect(model.feed).toEqual([{ kind: 'event', at: revision.createdAt, ev: revision }]);
    const versions = model.userVersionsByGroup.get(previous.id)!;
    expect(versions.map((event) => event.content)).toEqual([previous.content, revision.content]);
    const markup = renderToStaticMarkup(createElement(UserMessageBubble, { versions, onRefresh: () => undefined }));
    expect(markup).toContain(revision.content);
    expect(markup).toContain('aria-label="上一版本"');
    expect(markup).not.toContain('编辑并重发');
    expect(markup).not.toContain('保存并重发');
  });

  it.each(['accepted', 'applied', 'unknown'] as const)('keeps a %s steering receipt next to the same task delivery', (v3SteerStatus) => {
    const reply = delivery('run-one', '检查完成', '2026-12-04T12:01:00Z');
    const instruction = {
      ...reply, id: 'ev-steer', kind: 'user_message' as const, runId: null, createdAt: '2026-12-04T12:00:00Z',
      metadata: { followUpMode: 'steer', routedTo: 'continue_task', v3SteerStatus },
    };
    const { feed } = buildConversationFeed([instruction, reply], [], true);
    expect(shouldShowSteerReceipt(feed, 0, instruction, true)).toBe(true);
    expect(shouldShowSteerReceipt(feed, 0, instruction)).toBe(false);
  });
  it('updates repeated warnings and a timed-out Run in the original feed position', () => {
    const first = { ...delivery('run-alert', '第一次卡死告警', '2026-12-04T12:00:00Z'),
      id: 'warn-first', kind: 'task_card' as const, metadata: { reportMode: 'escalate_stalled' } };
    const changed = { ...first, id: 'warn-again', content: '同一轮再次卡死', createdAt: '2026-12-04T12:02:00Z' };
    const failed = { ...changed, id: 'warn-timeout', kind: 'run_failed' as const, content: '执行超时', createdAt: '2026-12-04T12:03:00Z' };
    const after = delivery('run-unrelated', '其他事项已交付', '2026-12-04T12:01:00Z');
    const before = buildConversationFeed([first, after], [], true).feed[0]!;
    const during = buildConversationFeed([first, after, changed], [], true).feed;
    const late = { ...changed, id: 'warn-late', createdAt: '2026-12-04T12:04:00Z' };
    const final = buildConversationFeed([first, after, changed, failed, late], [], true).feed;
    expect(during).toHaveLength(2);
    expect(during[0]).toMatchObject({ at: first.createdAt, ev: changed });
    expect(final).toHaveLength(2);
    expect(final[0]).toMatchObject({ at: first.createdAt, ev: failed });
    expect(getFeedItemKey(during[0]!)).toBe(getFeedItemKey(before));
    expect(getFeedItemKey(final[0]!)).toBe(getFeedItemKey(before));
  });

  it('places current approvals in the transcript by request time', () => {
    const approval = { id: 'workspace-edit:example', taskId: 'task-outside-recent', runId: 'run-approve', actionKind: 'system_change',
      summary: '修改文件需要批准', payloadPreview: '', createdAt: '2026-12-04T12:01:00Z' };
    const before = delivery('run-before', '旧交付', '2026-12-04T12:00:00Z');
    const after = delivery('run-after', '新交付', '2026-12-04T12:02:00Z');
    const { feed } = buildConversationFeed([before, after], [], true, [approval]);
    expect(feed.map(item => item.kind)).toEqual(['event', 'approval', 'event']);
    expect(feed[1]).toMatchObject({ approval });
  });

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

  it('shows the original follow-up and a task link in the handback receipt when the source task is outside the recent list', () => {
    const event: TimelineEvent = {
      ...delivery('run-handback', '请在主对话重新发送，并指定目标事项或说明要新建事项。', '2026-12-04T12:00:00Z'),
      kind: 'assistant_reply', taskId: null, runId: null,
      metadata: { workerHandback: { taskId: 'task-original', runId: 'run-handback', originEventId: 'ev-origin',
        title: '修复账单', preview: '请另外核对 <b> 月报。' } },
    };
    const model = buildConversationFeed([event], [], true);
    const markup = renderToStaticMarkup(createElement(ConversationFeedItem, {
      ...model, item: model.feed[0]!, idx: 0, itemKey: 'ev:' + event.id, tasks: [], livenessByTask: {},
      highlighted: false, routingV3: true, projectName: () => undefined,
      onJumpToKey: () => undefined, onOpenTask: () => undefined, onOpenDelivery: () => undefined, onSteerTask: () => undefined,
      onConvertToTask: () => undefined, onRefresh: () => undefined,
    }));
    expect(markup.match(/<a /g)).toHaveLength(1);
    expect(markup).toContain('href="?task=task-original"');
    expect(markup).toContain('查看来源事项「修复账单」');
    expect(markup).toContain('请另外核对 &lt;b&gt; 月报。');
    expect(markup).toContain('请在主对话重新发送');
    expect(markup).not.toContain('误判？转为后台任务执行');
  });

  it('renders automatic self-check and masked usage on the full delivery card', () => {
    const event = delivery('run-checked', '交付内容', '2026-12-04T12:00:00Z');
    event.metadata = {
      ...event.metadata,
      turnChecks: { status: 'warn', flaggedCount: 1, checks: [{ message: '有未处理的工具错误' }] },
      usageReceipt: { line: 'in=20 out=10' },
    };
    const markup = renderToStaticMarkup(createElement(DeliveryVersionCard, {
      deliveries: [event],
      onOpenTask: () => undefined,
      onRefresh: () => undefined,
    }));
    expect(markup).toContain('1 项自检提醒');
    expect(markup).toContain('有未处理的工具错误');
    expect(markup).toContain('in=20 out=10');
    expect(markup).not.toContain('满意，此次执行准确');
    expect(markup).not.toContain('有偏差，填写反馈');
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

  it('puts the full workspace approval reason once in the inline decision and keeps it visible when the card is folded', () => {
    const task = { id: 'task-one', title: '交接清单', status: 'waiting_approval',
      activeRunId: 'run-current', mergedAt: null } as Task;
    const target = '/project/交接清单.txt';
    const headline = `修改文件「${target}」需要批准。该事项已读取外部工具 reports__read。`;
    const approval = {
      id: 'workspace-edit:current', taskId: task.id, runId: 'run-current', actionKind: 'system_change',
      summary: headline, payloadPreview: JSON.stringify({ target, before: '旧版本', after: '新版本' }),
      payloadDigest: 'locked', operationTool: 'edit_file' as const, createdAt: '',
    };
    const render = (taskApproval = approval, redirect = false) => renderToStaticMarkup(createElement(TaskFocusStatusBanner, {
      task, turnCount: 2, currentTurnIndex: 2, headline, archived: false, isRunning: false,
      taskApproval, approvalRedirect: redirect ? createElement('div', null, '请确认新方向') : undefined,
      onRefresh: () => undefined,
    }));
    const inline = render();
    expect(inline).toContain(`>${headline}</dd>`);
    expect(inline).not.toContain(`>${headline}</p>`);
    expect(inline).toContain('第 2 轮');
    expect(inline).toContain('批准这次修改');
    expect(render(approval, true)).toContain(`>${headline}</p>`);
    expect(render({ ...approval, runId: 'old-run' })).toContain(`>${headline}</p>`);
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

  it('shows the active turn instruction when the new run has not reported any progress', () => {
    const task = { id: 'task-focus', activeRunId: 'run-latest', status: 'running', intent: '原事项目标' } as Task;
    const previous = { id: 'run-earlier', taskId: task.id, status: 'succeeded', summary: '旧轮交付',
      executorId: 'pi', createdAt: '2026-12-04T12:00:00Z' } as Run;
    const current = { ...previous, id: 'run-latest', status: 'running', summary: null,
      triggerInstruction: '重算第二轮的异常行', createdAt: '2026-12-04T12:01:00Z' } as Run;
    const detail: TaskDetailPayload = { task, runs: [previous, current], events: [], artifacts: [], audit: [] };
    expect(readFocusRunSummary(task, detail, buildTaskTurns(task, detail), null, true))
      .toMatchObject({ currentTurnIndex: 2, headline: '重算第二轮的异常行' });
    const laggingDetail = { ...detail, task: { ...task, activeRunId: previous.id },
      previousDelivery: { id: 'delivery-from-old-snapshot', runId: 'run-earliest' } };
    expect(readFocusRunSummary(task, laggingDetail, buildTaskTurns(task, laggingDetail), null, true).deliveryId).toBeNull();
  });

  it.each([
    ['delivery-status: 交付标记必须为 ready', 'delivery-status: 交付标记必须为 ready'],
    ['PASS 输入校验\nAssertionError: 配送阈值错误\n其他日志', 'AssertionError: 配送阈值错误'],
    ['PASS 输入校验\n正在校验配送规则', undefined],
    ['PASS 输入校验', undefined],
    ['OK', undefined],
  ])('selects a useful check diagnostic from the current masked output %s', (output, diagnostic) => {
    const detail: TaskDetailPayload = { task: {} as Task, runs: [], events: [], artifacts: [], audit: [
      { id: 1, runId: 'run-current', entryType: 'project_check', summary: '检查失败（退出码 1）', createdAt: '',
        detailJson: JSON.stringify({ status: 'failed', outputPreview: output }) },
    ] };
    expect(readCurrentRunResult(detail, 'run-current')?.failedCheck).toBe(diagnostic);
  });

  it('leaves a missing Diff section empty when a different filename shares its prefix', () => {
    const lines = ['diff --git a/docs/guide v2.md b/docs/guide v2.md', '--- a/docs/guide v2.md', '+++ b/docs/guide v2.md', '+另一份文件'];
    expect(extractFileDiffLines(lines, 'docs/guide')).toBeNull();
    expect(extractFileDiffLines(lines, 'docs/guide v2.md')).toEqual(lines);
    const moved = ['diff --git a/docs/guide b/docs/guide v2.md', 'similarity index 100%', 'rename from docs/guide', 'rename to docs/guide v2.md'];
    expect(extractFileDiffLines(moved, 'docs/guide')).toBeNull();
    expect(extractFileDiffLines(moved, 'docs/guide v2.md')).toEqual(moved);
  });

  it('labels deferred Diff actions without displaying their internal branch alongside real filenames', () => {
    const deferred: TaskArtifactPayload = {
      id: 'patch', kind: 'diff', title: '代码变更 · pegas/task-1-run-23456789 · 1 个文件', filePath: '/data/patch.diff',
      createdAt: '', mimeType: 'text/x-diff', diffDeferred: true,
    };
    const report: TaskArtifactPayload = {
      id: 'report', kind: 'file', title: '说明', filePath: 'docs/report.md', createdAt: '', mimeType: 'text/markdown',
    };
    const current = renderToStaticMarkup(createElement(TurnArtifactDisclosure, {
      taskId: 'task-1', artifacts: [deferred], diffLabel: '查看本轮 Diff',
    }));
    expect(current).toContain('查看本轮 Diff');
    expect(current).not.toContain('task-1-run-23456789');
    const historical = renderToStaticMarkup(createElement(TurnArtifactDisclosure, {
      taskId: 'task-1', artifacts: [deferred, report],
    }));
    expect(historical).toContain('查看改动与产物');
    expect(historical).toContain('report.md');
    expect(historical).not.toContain('task-1-run-23456789');
    const empty = renderToStaticMarkup(createElement(TurnArtifactDisclosure, {
      taskId: 'task-1', artifacts: [{ ...deferred, diff: {
        ownedSnapshot: true, branch: 'pegas/task-1-run-23456789', files: [], lines: [], commits: [], truncated: false,
      } }],
    }));
    expect(empty).toContain('工作区快照');
    expect(empty).not.toContain('task-1-run-23456789');
  });

  it('reads the authoritative detail Run and keeps longer execution traces behind a disclosure', () => {
    const task: Task = {
      id: 'task-one', projectId: null, title: '配送规则', intent: '修复配送规则', clarifiedGoal: null,
      workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
      executorId: 'pi', status: 'waiting_approval', mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
      activeRunId: 'run-old', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:05:00Z',
    };
    const nextTask: Task = { ...task, status: 'running', activeRunId: 'run-current', updatedAt: '2026-12-01T10:10:00Z' };
    const previous: Run = {
      id: 'run-old', taskId: task.id, executorId: 'pi', executionMode: 'standard', triggerKind: 'initial',
      status: 'waiting_approval', pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null,
      worktreeCleanedAt: null, executorSessionRef: null, contextSnapshotPath: null, summary: '已处理的旧审批',
      errorMessage: null, startedAt: task.createdAt, finishedAt: task.updatedAt, createdAt: task.createdAt,
    };
    const current: Run = { ...previous, id: 'run-current', parentRunId: previous.id, triggerKind: 'resume_child',
      status: 'running', summary: null, startedAt: nextTask.updatedAt, finishedAt: null, createdAt: nextTask.updatedAt };
    const detail: TaskDetailPayload = { task: nextTask, runs: [previous, current], artifacts: [], events: [], audit: [
      { id: 1, runId: previous.id, entryType: 'progress_note', summary: '旧轮过程细节', createdAt: task.updatedAt },
      { id: 2, runId: current.id, entryType: 'progress_note', summary: '正在验证新的配送规则', createdAt: nextTask.updatedAt },
    ] };
    const noop = () => undefined;
    const render = (initialDetail: TaskDetailPayload) => renderToStaticMarkup(createElement(TaskFocusView, {
      task, initialDetail, projects: [], approvals: [], archived: false, routingV3: true, backLabel: '返回',
      onBack: noop, onOpenOtherTask: noop, onToggleArchive: noop, onUnarchive: noop, onRefresh: noop, onOpenDelivery: noop,
    }));
    const running = render(detail);
    expect(running).toContain('正在验证新的配送规则');
    expect(running).not.toContain('已处理的旧审批');
    expect(running).not.toContain('旧轮过程细节');
    expect(running).toContain('aria-expanded="false"');
    const withPrevious = render({ ...detail, previousDelivery: { id: 'delivery-old', runId: previous.id } });
    expect(withPrevious).toContain('查看第 1 轮交付');
    const completed = render({ ...detail, task: { ...nextTask, status: 'completed' },
      runs: [previous, { ...current, status: 'succeeded', summary: '已核对配送规则' }], acceptanceRunId: current.id });
    expect(completed).toContain('查看本轮交付');
    const missing = render({ ...detail, task: { ...nextTask, status: 'completed' },
      runs: [previous, { ...current, status: 'succeeded' }], acceptanceRunId: null });
    expect(missing).not.toContain('查看本轮交付');
  });

  it('bounds initial V3 history cards and preserves an older current round and its previous report link', () => {
    const task: Task = {
      id: 'task-long-history', projectId: null, title: '长期配送维护', intent: '更新配送规则', clarifiedGoal: null,
      workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
      executorId: 'pi', status: 'waiting_approval', mergedAt: null, reopenedCount: 299, upstreamTaskIds: [],
      activeRunId: 'run-120', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:06:00Z',
    };
    const runs: Run[] = Array.from({ length: 300 }, (_, index) => {
      const number = index + 1;
      const at = new Date(Date.parse(task.createdAt) + index * 1000).toISOString();
      return {
        id: `run-${number}`, taskId: task.id, executorId: 'pi', executionMode: 'standard',
        status: number === 120 ? 'waiting_approval' : 'succeeded',
        triggerInstruction: `轮次指令 ${number}。`, pgid: null, leaseExpiresAt: null, branchName: null,
        worktreePath: null, worktreeCleanedAt: null, executorSessionRef: null, contextSnapshotPath: null,
        summary: `专属报告 ${number}。\n\n${'**已验证** [详情](https://example.test/report)\n\n'.repeat(6)}`,
        errorMessage: null, startedAt: at, finishedAt: at, createdAt: at,
      };
    });
    const noop = () => undefined;
    const renderFocus = (selectedApprovalId?: string) => renderToStaticMarkup(createElement(TaskFocusView, {
      task, initialDetail: { task, events: [], runs, artifacts: [], audit: [],
        previousDelivery: { id: 'older-delivery', runId: 'run-118' },
        approvalHistory: [{ id: 'original-approval', runId: 'run-1', summary: '首轮脚本变更', status: 'approved',
          resolvedAt: task.createdAt }] },
      selectedApprovalId,
      projects: [], approvals: [{ id: 'approve-120', taskId: task.id, runId: task.activeRunId!,
        actionKind: 'system_change', summary: '第 120 轮要批准', payloadPreview: '', createdAt: task.updatedAt }],
      archived: false, routingV3: true, backLabel: '返回', onBack: noop, onOpenOtherTask: noop,
      onToggleArchive: noop, onUnarchive: noop, onRefresh: noop, onOpenDelivery: noop,
    }));
    const markup = renderFocus();
    expect(markup).not.toContain('专属报告 1。');
    expect(markup).not.toContain('专属报告 292。');
    expect(markup).toContain('轮次指令 120。');
    expect(markup).toContain('第 120 轮要批准');
    expect(markup).toContain('查看第 118 轮交付');
    expect(markup).toContain('专属报告 293。');
    expect(markup).toContain('专属报告 300。');
    expect(markup).toContain('查看更早轮次');
    expect(markup).not.toContain('首轮脚本变更');
    const reopened = renderFocus('original-approval');
    expect(reopened).toContain('原通知 · 第 1 轮审批');
    expect(reopened).toContain('已批准');
    expect(reopened).toContain('首轮脚本变更');
    expect(reopened).toContain('第 120 轮要批准');
    expect(reopened).not.toContain('专属报告 1。');
    expect(renderFocus('other-task-approval')).toBe(markup);
    expect(renderFocus('approve-120')).toBe(markup);
  });

  it('leaves the approval preview and rejection input collapsed on the initial decision card', () => {
    const markup = renderToStaticMarkup(createElement(WorkspaceEditDecisionCard, {
      title: '更新配送说明', onRefresh: () => undefined,
      approval: { id: 'workspace-edit:long', taskId: 'task-one', runId: 'run-current',
        actionKind: 'system_change', summary: '修改说明', approvalDigest: 'locked',
        payloadPreview: JSON.stringify({ target: 'docs/shipping.txt', before: '原始片段\n'.repeat(80), after: '修改片段\n'.repeat(80) }),
        createdAt: '2026-12-01T10:00:00Z' },
    }));
    expect(markup).toContain('<details class="t-sm"><summary');
    expect(markup).toContain('查看修改前后');
    expect(markup).toContain('修改片段');
    expect(markup).toContain('附理由拒绝');
    expect(markup).not.toContain('<input');
  });

  it('aligns agent feed slots to a unified left edge (max-w-[88%]) and keeps user task chip flush-right before hover trace', () => {
    const first = delivery('run-first', '第一轮摘要', '2026-12-04T12:00:00Z');
    const latest = delivery('run-latest', '最新摘要', '2026-12-04T12:02:00Z');
    const model = buildConversationFeed([first, latest], [], true);
    const renderItem = (idx: number) => renderToStaticMarkup(createElement(ConversationFeedItem, {
      ...model, item: model.feed[idx]!, idx, itemKey: getFeedItemKey(model.feed[idx]!), tasks: [], livenessByTask: {},
      highlighted: false, routingV3: true, projectName: () => undefined,
      onJumpToKey: () => undefined, onOpenTask: () => undefined, onOpenDelivery: () => undefined,
      onSteerTask: () => undefined, onConvertToTask: () => undefined, onRefresh: () => undefined,
    }));

    const supersededMarkup = renderItem(0);
    const latestMarkup = renderItem(1);
    expect(supersededMarkup).toContain('w-full max-w-[88%]');
    expect(supersededMarkup).not.toContain('pl-7');
    expect(latestMarkup).toContain('w-full max-w-[88%]');
    expect(latestMarkup).not.toContain('ml-7');

    const userEvent: TimelineEvent = {
      id: 'ev-user-1', kind: 'user_message', taskId: 'task-1', runId: null,
      content: '那你去修一下，提个pr', sourceChannel: 'web', externalMessageId: null, steerConsumedByRunId: null,
      createdAt: '2026-12-04T12:01:00Z',
      metadata: {
        routedTo: 'continue_task',
        routerTrace: { stage: 1, systemPrompt: 's', userPrompt: 'u', rawResponse: 'r', decision: { action: 'continue_task' } },
      },
    };
    const task = { id: 'task-1', title: '修复 telegram 发送', status: 'running' } as Task;
    const userMarkup = renderToStaticMarkup(createElement(UserMessageBubble, {
      versions: [userEvent], linkedTask: task, onOpenTask: () => undefined, onRefresh: () => undefined,
    }));
    expect(userMarkup).toContain('group flex flex-col items-end');
    expect(userMarkup.indexOf('Router 透视')).toBeGreaterThan(-1);
    expect(userMarkup.indexOf('→ 修复 telegram 发送')).toBeGreaterThan(userMarkup.indexOf('Router 透视'));
  });
});
