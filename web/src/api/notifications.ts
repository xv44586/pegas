import type { SseMessage, TaskLivenessSnapshot } from '@pegas/contracts';
import { getDesktopBridge, type PegasDesktopBridge } from './client.js';

export interface BrowserNotificationCtor {
  permission: 'default' | 'denied' | 'granted';
  new (title: string, options?: { body?: string }): unknown;
}

export interface NotificationEnv {
  desktopBridge?: PegasDesktopBridge;
  browserNotification?: BrowserNotificationCtor;
  isPageHidden?: boolean;
}

export type NotificationDispatchResult = 'desktop' | 'browser' | 'skipped';

function resolveBrowserNotification(): BrowserNotificationCtor | undefined {
  if (typeof globalThis === 'undefined') return undefined;
  const ctor = (globalThis as unknown as { Notification?: BrowserNotificationCtor }).Notification;
  return typeof ctor === 'function' ? ctor : undefined;
}

export function dispatchClientNotification(
  title: string,
  body: string,
  env?: NotificationEnv,
): NotificationDispatchResult {
  const isPageHidden = env && 'isPageHidden' in env
    ? env.isPageHidden === true
    : (typeof document === 'undefined' ? true : document.hidden);
  if (!isPageHidden) return 'skipped';

  const bridge = env && 'desktopBridge' in env ? env.desktopBridge : getDesktopBridge();
  if (bridge?.notify) {
    try {
      bridge.notify(title, body);
      return 'desktop';
    } catch {
      return 'skipped';
    }
  }

  const NotificationCtor = env && 'browserNotification' in env ? env.browserNotification : resolveBrowserNotification();
  if (NotificationCtor && NotificationCtor.permission === 'granted') {
    try {
      new NotificationCtor(title, { body });
      return 'browser';
    } catch {
      return 'skipped';
    }
  }

  return 'skipped';
}

export interface SseNotificationTracker {
  seedLiveness: (snapshots: TaskLivenessSnapshot[]) => void;
  handleMessage: (msg: SseMessage) => void;
}

function livenessKey(snapshot: TaskLivenessSnapshot): string {
  return `${snapshot.taskId}:${snapshot.runId}`;
}

export function createSseNotificationTracker(
  notifyFn: (title: string, body: string) => void = (title, body) => {
    dispatchClientNotification(title, body);
  },
): SseNotificationTracker {
  const stalledByRun = new Map<string, boolean>();
  const notifiedApprovals = new Set<string>();

  return {
    seedLiveness(snapshots: TaskLivenessSnapshot[]) {
      for (const snap of snapshots) {
        stalledByRun.set(livenessKey(snap), snap.health === 'stalled');
      }
    },

    handleMessage(msg: SseMessage) {
      if (msg.type === 'run_liveness') {
        const snap = msg.snapshot;
        const key = livenessKey(snap);
        const isStalled = snap.health === 'stalled';
        const wasStalled = stalledByRun.get(key) === true;
        stalledByRun.set(key, isStalled);
        if (isStalled && !wasStalled) {
          const title = `⚠ 任务疑似卡死：${snap.taskTitle || snap.taskId}`;
          const phase = snap.currentPhase ? `（步骤：${snap.currentPhase}）` : '';
          const body = snap.watchdogNote
            ? `${snap.watchdogNote}${phase}`
            : `任务已静默 ${snap.lastActivityAgoSec} 秒${phase}`;
          notifyFn(title, body);
        }
        return;
      }

      if (msg.type === 'approval_requested') {
        if (getDesktopBridge()?.nativeApprovalNotifications) return;
        if (notifiedApprovals.has(msg.approvalId)) return;
        notifiedApprovals.add(msg.approvalId);
        notifyFn('Pegas 待你拍板', msg.summary);
      }
    },
  };
}
