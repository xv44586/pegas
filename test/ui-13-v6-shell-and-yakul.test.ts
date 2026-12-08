import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { PEGAS_VERSION, type OutboxMessageRecord, type Project, type Task, type TimelineEvent } from '../packages/contracts/src/index.js';
import { liveLogStore } from '../web/src/api/live-log-store.js';
import { PegasAvatar } from '../web/src/components/PegasAvatar.js';
import { ComposerProjectPill } from '../web/src/components/studio/ComposerProjectPill.js';
import { deliveryReceiptText, stripInlineMarkdown } from '../web/src/components/studio/conversation-feed.js';
import { CapabilitiesModal } from '../web/src/components/studio/CapabilitiesModal.js';
import { EmergencyStopButton } from '../web/src/components/studio/EmergencyStopButton.js';
import { NotificationsModal } from '../web/src/components/studio/NotificationsModal.js';
import { RightDrawerContextTab } from '../web/src/components/studio/RightDrawerContextTab.js';
import { TaskFocusHeader } from '../web/src/components/studio/TaskFocusHeader.js';
import { ConversationPage } from '../web/src/pages/ConversationPage.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');

describe('V6.0 shell convergence & Yakul mascot replacement', () => {
  it('increments PEGAS_VERSION to 2.9.0', () => {
    expect(PEGAS_VERSION).toBe('2.9.0');
  });

  it('physically removes obsolete V5 multi-entry pages (Subtract Before You Add)', () => {
    expect(existsSync('web/src/pages/InboxPage.tsx')).toBe(false);
    expect(existsSync('web/src/pages/TasksPage.tsx')).toBe(false);
    expect(existsSync('web/src/pages/BriefingPage.tsx')).toBe(false);
    expect(existsSync('web/src/components/studio/InboxDetailPane.tsx')).toBe(false);
    expect(existsSync('web/src/components/studio/inbox-model.ts')).toBe(false);
    expect(existsSync('web/src/components/studio/DynamicCapsule.tsx')).toBe(false);
    expect(existsSync('web/src/components/studio/ComposerEmergencyStatus.tsx')).toBe(false);
  });

  it('ships all Yakul mascot icons for web and desktop', () => {
    const requiredAssets = [
      'web/public/favicon.ico',
      'web/public/favicon-16x16.png',
      'web/public/favicon-32x32.png',
      'web/public/apple-touch-icon.png',
      'web/public/pegas-avatar-light-128.png',
      'web/public/pegas-avatar-dark-128.png',
      'web/public/pegas-avatar-transparent-128.png',
      'desktop/assets/app-icon-1024.png',
      'desktop/assets/app-icon-512.png',
      'desktop/assets/app-icon-256.png',
      'desktop/assets/trayIconTemplate.png',
      'desktop/assets/trayIconTemplate@2x.png',
    ];
    for (const file of requiredAssets) {
      expect(existsSync(file), `missing asset ${file}`).toBe(true);
    }
  });

  it('caps liveLogStore SSE ring buffer at 40 entries and supports clear()', () => {
    liveLogStore.clear();
    for (let i = 1; i <= 55; i += 1) {
      liveLogStore.push('task_updated', `event-${i}`, `task-${i}`);
    }
    const snap = liveLogStore.getSnapshot();
    expect(snap).toHaveLength(40);
    expect(snap[0]?.summary).toBe('event-55');
    expect(snap[39]?.summary).toBe('event-16');
    liveLogStore.clear();
    expect(liveLogStore.getSnapshot()).toHaveLength(0);
  });

  it('renders PegasAvatar, ComposerProjectPill, and RightDrawerContextTab cleanly via SSR', () => {
    const avatarHtml = renderToStaticMarkup(createElement(PegasAvatar, { size: 24 }));
    expect(avatarHtml).toContain('/pegas-avatar-light-128.png');
    expect(avatarHtml).toContain('/pegas-avatar-dark-128.png');

    const project = { id: 'p1', name: 'pegas', rootPath: '/tmp/pegas' } as Project;
    const pillHtml = renderToStaticMarkup(createElement(ComposerProjectPill, {
      projects: [project],
      lockedProjectId: 'p1',
      onChange: () => {},
    }));
    expect(pillHtml).toContain('@pegas');
    expect(pillHtml).toContain('取消项目锁定');

    const task = { id: 't1', status: 'running', title: 'Test', intent: 'Test' } as Task;
    const ctxHtml = renderToStaticMarkup(createElement(RightDrawerContextTab, {
      task,
      project,
      detail: null,
    }));
    expect(ctxHtml).toContain('项目：pegas');
    expect(ctxHtml).not.toContain('状态：running');
  });

  it('defines .t-xs and every unfallback CSS custom property referenced in web/src', () => {
    const css = readFileSync('web/src/index.css', 'utf8');
    expect(css).toMatch(/\.t-xs\s*\{/);
    const defined = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]!));
    const missing: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(tsx?|css)$/.test(entry.name) && full !== 'web/src/index.css') {
          const text = readFileSync(full, 'utf8');
          for (const match of text.matchAll(/var\((--[a-z0-9-]+)\)/g)) {
            if (!defined.has(match[1]!)) missing.push(`${match[1]} in ${full}`);
          }
        }
      }
    };
    walk('web/src');
    expect(missing).toEqual([]);
  });

  it('strips inline markdown markers from delivery receipts and summaries', () => {
    expect(stripInlineMarkdown('因为 **Pegas 的电脑操作由独立的 `CuaDriver` 进程执行**，macOS 会单独判断。'))
      .toBe('因为 Pegas 的电脑操作由独立的 CuaDriver 进程执行，macOS 会单独判断。');
    const ev = {
      id: 'ev-1',
      taskId: 't-1',
      kind: 'delivery_card',
      content: '因为 **Pegas 的电脑操作由独立的 `CuaDriver` 进程执行**。',
      metadata: {},
      createdAt: '2026-12-06T08:00:00.000Z',
    } as unknown as TimelineEvent;
    const receipt = deliveryReceiptText(ev, { id: 't-1', title: 'CUA 权限' } as Task);
    expect(receipt.summary).not.toContain('**');
    expect(receipt.summary).not.toContain('`');
    expect(receipt.summary).toContain('CuaDriver');
  });

  it('renders right drawer header toggle as an icon button instead of text label', () => {
    const html = renderToStaticMarkup(createElement(TaskFocusHeader, {
      task: { id: 't1', status: 'completed', title: 'CUA 权限', intent: 'CUA 权限' } as Task,
      archived: false,
      routingV3: true,
      expanded: false,
      drawerOpen: false,
      cumulativeFileCount: 0, hasChanges: false,
      otherApprovals: [],
      backLabel: '收起',
      onBack: () => {},
      onToggleExpand: () => {},
      onToggleDrawer: () => {},
      onOpenOtherTask: () => {},
      onOpenArchive: () => {},
      onToggleArchive: () => {},
    }));
    expect(html).toContain('aria-label="收起"');
    expect(html).not.toMatch(/class="md:hidden[^"]*"[^>]*aria-label="收起"/);
    expect(html).toContain('aria-label="完整档案"');
    expect(html).not.toContain('aria-label="累计改动"');
    expect(html).not.toContain('<span>收起</span>');
  });

  it('renders CapabilitiesModal with management tabs: 记忆与项目, Skills, and MCP 与工具', () => {
    const html = renderToStaticMarkup(createElement(CapabilitiesModal, {
      open: true,
      projects: [],
      onClose: () => {},
      onRefresh: () => {},
      onOpenTask: () => {},
    }));
    expect(html).toContain('记忆与项目');
    expect(html).toContain('Skills');
    expect(html).toContain('MCP 与工具');
    expect(html).toContain('定时任务');
  });

  it('keeps briefing, reminders, approvals, clarifications, and watchdog cards out of ConversationPage and surfaces pending actions in NotificationsModal', () => {
    const clarifyingTask = { id: 't-clarify', status: 'clarifying', title: '需要澄清的任务', intent: '澄清', activeRunId: 'run-c' } as Task;
    const approvalTask = { id: 't-approve', status: 'waiting_approval', title: '等待审批的任务', intent: '审批', activeRunId: 'run-a' } as Task;
    const approvalItem = {
      id: 'apr-1',
      taskId: approvalTask.id,
      runId: 'run-a',
      actionKind: 'run_command',
      summary: '执行 git push',
      payloadPreview: 'git push origin main',
      createdAt: '2026-12-07T02:10:00.000Z',
    };
    const clarificationEv = {
      id: 'ev-clarify',
      taskId: clarifyingTask.id,
      runId: 'run-c',
      kind: 'clarification_question',
      content: '请确认目标分支',
      metadata: { workerClarification: { questionId: 'q-1', reason: '需要确认分支' } },
      sourceChannel: 'web',
      createdAt: '2026-12-07T02:05:00.000Z',
    } as unknown as TimelineEvent;
    const stalledEv = {
      id: 'ev-stalled',
      taskId: approvalTask.id,
      runId: 'run-a',
      kind: 'task_card',
      content: '卡死告警',
      metadata: { reportMode: 'escalate_stalled' },
      sourceChannel: 'web',
      createdAt: '2026-12-07T02:06:00.000Z',
    } as unknown as TimelineEvent;

    const chatHtml = renderToStaticMarkup(createElement(ConversationPage, {
      timeline: [clarificationEv, stalledEv],
      tasks: [clarifyingTask, approvalTask],
      projects: [],
      approvals: [approvalItem],
      livenessByTask: {},
      llmConfigured: true,
      routingV3: true,
      approvalPolicy: 'ask',
      onOpenTask: () => {},
      onOpenDelivery: () => {},
      onOpenPreferences: () => {},
      onQuickSetting: async () => {},
      onRefresh: () => {},
    }));
    expect(chatHtml).not.toContain('daily-briefing-card');
    expect(chatHtml).not.toContain('outbox-reminders-card');
    expect(chatHtml).not.toContain('执行 git push');
    expect(chatHtml).not.toContain('请确认目标分支');
    expect(chatHtml).not.toContain('卡死告警');

    const emptyModalHtml = renderToStaticMarkup(createElement(NotificationsModal, {
      open: true,
      items: [],
      tasks: [],
      onClose: () => {},
      onOpenTask: () => {},
      onRefreshInbox: () => {},
    }));
    expect(emptyModalHtml).toContain('通知与每日早报');
    expect(emptyModalHtml).toContain('暂无待处理审批或未读通知');

    const unreadItem = {
      id: 'out-1',
      taskId: null,
      channel: 'local',
      kind: 'reminder',
      urgency: 'normal',
      summaryText: '十点开会提醒',
      payload: {},
      createdAt: '2026-12-07T02:00:00.000Z',
      readAt: null,
      archivedAt: null,
    } as unknown as OutboxMessageRecord;
    const populatedModalHtml = renderToStaticMarkup(createElement(NotificationsModal, {
      open: true,
      items: [unreadItem],
      approvals: [approvalItem],
      tasks: [clarifyingTask, approvalTask],
      onClose: () => {},
      onOpenTask: () => {},
      onRefreshInbox: () => {},
    }));
    expect(populatedModalHtml).toContain('pending-actions-section');
    expect(populatedModalHtml).toContain('等待审批的任务');
    expect(populatedModalHtml).toContain('需要澄清的任务');
    expect(populatedModalHtml).toContain('outbox-reminders-card');
    expect(populatedModalHtml).toContain('十点开会提醒');
  });

  it('hides EmergencyStopButton when idle and renders compact stop button when tasks are running', () => {
    const idleHtml = renderToStaticMarkup(createElement(EmergencyStopButton, {
      tasks: [],
      onRefresh: () => {},
    }));
    expect(idleHtml).toBe('');

    const runningTask = { id: 't1', status: 'running', title: 'Run', intent: 'Run' } as Task;
    const activeHtml = renderToStaticMarkup(createElement(EmergencyStopButton, {
      tasks: [runningTask],
      onRefresh: () => {},
    }));
    expect(activeHtml).toContain('emergency-stop-button');
    expect(activeHtml).toContain('停止 (1)');
  });
});
