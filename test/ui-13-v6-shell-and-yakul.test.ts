import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { PEGAS_VERSION, type Project, type Task } from '../packages/contracts/src/index.js';
import { liveLogStore } from '../web/src/api/live-log-store.js';
import { PegasAvatar } from '../web/src/components/PegasAvatar.js';
import { ComposerProjectPill } from '../web/src/components/studio/ComposerProjectPill.js';
import { RightDrawerContextTab } from '../web/src/components/studio/RightDrawerContextTab.js';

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
    expect(ctxHtml).toContain('状态：running');
  });
});
