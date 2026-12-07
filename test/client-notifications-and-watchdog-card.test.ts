import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Task, TaskLivenessSnapshot, TimelineEvent } from '../packages/contracts/src/index.js';
import {
  createSseNotificationTracker,
  dispatchClientNotification,
  type BrowserNotificationCtor,
} from '../web/src/api/notifications.js';
import { describeWatchdogNotice } from '../web/src/components/studio/watchdog-notice.js';

function makeSnapshot(overrides: Partial<TaskLivenessSnapshot> = {}): TaskLivenessSnapshot {
  return {
    taskId: 'task-1',
    runId: 'run-1',
    taskTitle: '排查图片输入',
    executorId: 'claude-code',
    health: 'healthy',
    elapsedSec: 400,
    lastActivityAgoSec: 320,
    currentPhase: '正在运行 wait_agent',
    tailPreview: '',
    lastCheckedAt: '2026-12-02T01:30:00.000Z',
    processAlive: true,
    leaseExpired: false,
    reportMode: 'silent',
    watchdogNote: '巡检正常',
    ...overrides,
  };
}

describe('Client notifications (Desktop bridge & Browser fallback) + Watchdog task_card', () => {
  it('prefers desktop bridge notify over browser Notification', () => {
    const desktopNotify = vi.fn();
    const browserCalls: Array<{ title: string; body?: string }> = [];
    class FakeBrowserNotification {
      static permission: 'default' | 'denied' | 'granted' = 'granted';
      constructor(title: string, options?: { body?: string }) {
        browserCalls.push({ title, body: options?.body });
      }
    }

    const res = dispatchClientNotification('标题', '正文', {
      desktopBridge: { notify: desktopNotify },
      browserNotification: FakeBrowserNotification as unknown as BrowserNotificationCtor,
    });
    expect(res).toBe('desktop');
    expect(desktopNotify).toHaveBeenCalledWith('标题', '正文');
    expect(browserCalls).toHaveLength(0);
  });

  it('falls back to browser Notification when granted and skips when not granted', () => {
    const browserCalls: Array<{ title: string; body?: string }> = [];
    class GrantedNotification {
      static permission: 'default' | 'denied' | 'granted' = 'granted';
      constructor(title: string, options?: { body?: string }) {
        browserCalls.push({ title, body: options?.body });
      }
    }
    class DefaultNotification {
      static permission: 'default' | 'denied' | 'granted' = 'default';
      constructor(title: string, options?: { body?: string }) {
        browserCalls.push({ title, body: options?.body });
      }
    }

    expect(
      dispatchClientNotification('待拍板', '需要确认', {
        desktopBridge: undefined,
        browserNotification: GrantedNotification as unknown as BrowserNotificationCtor,
      }),
    ).toBe('browser');
    expect(browserCalls).toEqual([{ title: '待拍板', body: '需要确认' }]);

    expect(
      dispatchClientNotification('待拍板', '需要确认', {
        desktopBridge: undefined,
        browserNotification: DefaultNotification as unknown as BrowserNotificationCtor,
      }),
    ).toBe('skipped');
    expect(browserCalls).toHaveLength(1);

    const foregroundCalls: Array<{ title: string; body: string }> = [];
    expect(
      dispatchClientNotification('待拍板', '前台静默', {
        desktopBridge: { notify: (title, body) => foregroundCalls.push({ title, body }) },
        browserNotification: GrantedNotification as unknown as BrowserNotificationCtor,
        isPageHidden: false,
      }),
    ).toBe('skipped');
    expect(foregroundCalls).toHaveLength(0);
    expect(browserCalls).toHaveLength(1);

    expect(
      dispatchClientNotification('待拍板', '后台推送', {
        desktopBridge: { notify: (title, body) => foregroundCalls.push({ title, body }) },
        isPageHidden: true,
      }),
    ).toBe('desktop');
    expect(foregroundCalls).toEqual([{ title: '待拍板', body: '后台推送' }]);
  });

  it('deduplicates stalled transitions, respects seeded state, and re-notifies after recovery', () => {
    const sent: Array<{ title: string; body: string }> = [];
    const tracker = createSseNotificationTracker((title, body) => sent.push({ title, body }));

    // Already-stalled task hydrated on connect should not fire a duplicate popup.
    tracker.seedLiveness([makeSnapshot({ taskId: 'task-old', runId: 'run-old', health: 'stalled', reportMode: 'escalate_stalled' })]);
    tracker.handleMessage({
      type: 'run_liveness',
      snapshot: makeSnapshot({ taskId: 'task-old', runId: 'run-old', health: 'stalled', reportMode: 'escalate_stalled' }),
    });
    expect(sent).toHaveLength(0);

    // Transition healthy -> stalled triggers once; repeated stalled probes do not spam.
    tracker.handleMessage({ type: 'run_liveness', snapshot: makeSnapshot({ health: 'healthy' }) });
    tracker.handleMessage({
      type: 'run_liveness',
      snapshot: makeSnapshot({ health: 'stalled', reportMode: 'escalate_stalled', watchdogNote: '疑似卡死：已静默 05:23' }),
    });
    tracker.handleMessage({
      type: 'run_liveness',
      snapshot: makeSnapshot({ health: 'stalled', reportMode: 'escalate_stalled', watchdogNote: '疑似卡死：已静默 06:23' }),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.title).toContain('任务疑似卡死');
    expect(sent[0]?.body).toContain('05:23');

    // Recovering to healthy and stalling again triggers a fresh notification.
    tracker.handleMessage({ type: 'run_liveness', snapshot: makeSnapshot({ health: 'healthy' }) });
    tracker.handleMessage({
      type: 'run_liveness',
      snapshot: makeSnapshot({ health: 'stalled', reportMode: 'escalate_stalled', watchdogNote: '疑似卡死：已静默 05:01' }),
    });
    expect(sent).toHaveLength(2);

    // approval_requested deduplicates by approvalId.
    tracker.handleMessage({ type: 'approval_requested', approvalId: 'apr-1', taskId: 'task-1', summary: '允许写入文件？' });
    tracker.handleMessage({ type: 'approval_requested', approvalId: 'apr-1', taskId: 'task-1', summary: '允许写入文件？' });
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ title: 'Pegas 待你拍板', body: '允许写入文件？' });
  });

  it('keeps watchdog notifications in the renderer while handing desktop approvals to the main process', () => {
    vi.stubGlobal('window', { pegasDesktop: { nativeApprovalNotifications: true } });
    try {
      const notify = vi.fn();
      const tracker = createSseNotificationTracker(notify);
      tracker.handleMessage({ type: 'approval_requested', approvalId: 'approval-desktop', taskId: 'task-1', summary: '审批' });
      expect(notify).not.toHaveBeenCalled();
      tracker.handleMessage({ type: 'run_liveness', snapshot: makeSnapshot({ health: 'stalled' }) });
      expect(notify).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('derives WatchdogNoticeCard view model for stalled, recovered, completed, and ambient task_card events', () => {
    const baseTask: Task = {
      id: 'task-1',
      projectId: null,
      title: '排查图片输入',
      intent: '排查图片输入',
      clarifiedGoal: '排查图片输入',
      workspaceMode: { kind: 'none' },
      workerProfile: 'general',
      executionMode: 'standard',
      executorId: 'claude-code',
      status: 'completed',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: 'run-1',
      createdAt: '2026-12-02T01:20:00.000Z',
      updatedAt: '2026-12-02T01:35:00.000Z',
    };

    const stalledEvent: TimelineEvent = {
      id: 'ev-1',
      taskId: 'task-1',
      runId: 'run-1',
      sourceChannel: 'scheduler',
      externalMessageId: null,
      kind: 'task_card',
      content: '⚠ 任务疑似卡死 (排查图片输入)：任务在 wait_agent 已静默 05:23',
      steerConsumedByRunId: null,
      metadata: {
        source: 'watchdog',
        reportMode: 'escalate_stalled',
        decisionContext: {
          background: '任务「排查图片输入」在步骤「正在运行 wait_agent」已静默 05:23（累计耗时 06:36，进程存活）。',
          decision: '请选择下一步恢复策略。',
          impact: '选择继续等待不中断当前进程。',
          riskLevel: 'medium',
          options: ['继续等待 5 分钟'],
        },
        snapshot: makeSnapshot({ health: 'stalled', reportMode: 'escalate_stalled' }),
      },
      createdAt: '2026-12-02T01:30:00.000Z',
    };

    const completedVm = describeWatchdogNotice(stalledEvent, baseTask);
    expect(completedVm.isStalledNotice).toBe(true);
    expect(completedVm.heading).toBe('Watchdog 疑似卡死提醒');
    expect(completedVm.statusTag).toBe('后续已完成');
    expect(completedVm.isStillStalled).toBe(false);
    expect(completedVm.detailText).toContain('已静默 05:23');

    const activeStalledVm = describeWatchdogNotice(
      stalledEvent,
      { ...baseTask, status: 'running' },
      makeSnapshot({ health: 'stalled', reportMode: 'escalate_stalled' }),
    );
    expect(activeStalledVm.statusTag).toBe('待处理');
    expect(activeStalledVm.isStillStalled).toBe(true);

    const recoveredVm = describeWatchdogNotice(
      stalledEvent,
      { ...baseTask, status: 'running' },
      makeSnapshot({ health: 'healthy', reportMode: 'silent' }),
    );
    expect(recoveredVm.statusTag).toBe('已恢复活跃');
    expect(recoveredVm.isStillStalled).toBe(false);

    const ambientEvent: TimelineEvent = {
      ...stalledEvent,
      id: 'ev-2',
      content: '[Watchdog] 排查图片输入：已运行 10:00 · Watchdog 巡检正常',
      metadata: {
        source: 'watchdog',
        reportMode: 'ambient_update',
        snapshot: makeSnapshot({ health: 'quiet', reportMode: 'ambient_update' }),
      },
    };
    const ambientVm = describeWatchdogNotice(ambientEvent, { ...baseTask, status: 'running' });
    expect(ambientVm.isStalledNotice).toBe(false);
    expect(ambientVm.heading).toBe('Watchdog 巡检进展');
    expect(ambientVm.statusTag).toBe('长耗时巡检');

    // Verify production wiring in ConversationPage and useSse (main chat filters task_card to avoid interrupting flow).
    const convPage = readFileSync(resolve(process.cwd(), 'web/src/pages/ConversationPage.tsx'), 'utf8');
    const feedItem = readFileSync(resolve(process.cwd(), 'web/src/components/studio/ConversationFeedItem.tsx'), 'utf8');
    expect(convPage).toContain("ev.kind !== 'task_card'");
    expect(feedItem).not.toContain('<WatchdogNoticeCard');

    const useSse = readFileSync(resolve(process.cwd(), 'web/src/api/useSse.ts'), 'utf8');
    expect(useSse).toContain('createSseNotificationTracker');
    expect(useSse).toContain('notifier.handleMessage(msg)');
  });
});
