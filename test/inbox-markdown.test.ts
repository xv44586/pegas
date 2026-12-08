import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { Run, Task, TimelineEvent } from '@pegas/contracts';
import type { TaskDetailPayload } from '../web/src/api/client.js';
import { MarkdownView } from '../web/src/components/MarkdownView.js';
import { bytesToBase64 } from '../web/src/components/studio/DeliveryImage.js';
import { FocusTurnCard } from '../web/src/components/studio/FocusTurnCard.js';
import { buildTaskTurns } from '../web/src/components/studio/turn-aggregator.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-img',
    projectId: null,
    title: '清屏按钮截图验收',
    intent: '截图交付',
    clarifiedGoal: null,
    workspaceMode: { kind: 'none' },
    workerProfile: 'general',
    executionMode: 'standard',
    executorId: 'pi',
    status: 'completed',
    mergedAt: null,
    reopenedCount: 0,
    upstreamTaskIds: [],
    activeRunId: 'run-2',
    createdAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:05:00.000Z',
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    taskId: 'task-img',
    executorId: 'pi',
    executionMode: 'standard',
    status: 'succeeded',
    triggerKind: 'initial',
    triggerInstruction: null,
    pgid: null,
    leaseExpiresAt: null,
    branchName: null,
    worktreePath: null,
    worktreeCleanedAt: null,
    executorSessionRef: null,
    contextSnapshotPath: null,
    summary: null,
    errorMessage: null,
    startedAt: '2026-12-07T10:00:01.000Z',
    finishedAt: '2026-12-07T10:01:00.000Z',
    createdAt: '2026-12-07T10:00:00.000Z',
    ...overrides,
  };
}

describe('Delivery Markdown rendering', () => {
  it('renders the historical table and makes local file references actionable', () => {
    const text = [
      '完整版写在 `装修博主_头部拆解.md`。',
      '',
      '| 原型 | 收入公式 |',
      '|---|---|',
      '| 流量 | **佣金** |',
      '',
      '[`本地文件.md`](./本地文件.md)',
      '',
      '[引用报告][report]',
      '',
      '[report]: ./完整%2520报告.md',
      '',
      '<script>doNotRun()</script>',
      '',
      '![remote](https://example.com/hidden.png)',
      '',
      '[unsafe](javascript:alert%281%29) [官网](https://example.com)',
    ].join('\n');
    const html = renderToStaticMarkup(createElement(MarkdownView, { text, onOpenFile: () => {} }));
    expect(html).toContain('<table');
    expect(html).toContain('<th scope="col"');
    expect(html).toContain('<strong>佣金</strong>');
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(3);
    expect(html).toContain('装修博主_头部拆解.md');
    expect(html).toContain('href="https://example.com"');
    expect(html).not.toMatch(/<img|<script|javascript:/);
    expect(renderToStaticMarkup(createElement(MarkdownView, { text }))).not.toContain('<button');
  });

  it('invokes renderImage only for local bitmaps and SVGs while blocking remote/data/javascript images', () => {
    const rendered: Array<{ path: string; alt: string; interactive: boolean }> = [];
    const text = [
      '![清屏效果](./shots/after.png)',
      '',
      '![架构图][svg-ref]',
      '',
      '[![缩略图](./shots/thumb.png)](./shots/full.png)',
      '',
      '![remote](https://example.com/hidden.png)',
      '![data](data:image/svg+xml,<svg/>)',
      '![js](javascript:alert(1))',
      '',
      '[清屏前](./before.png) · [SVG图](./arch.svg) · `inline.webp`',
      '',
      '[svg-ref]: ./diagrams/flow.svg',
    ].join('\n');

    const html = renderToStaticMarkup(createElement(MarkdownView, {
      text,
      onOpenFile: () => {},
      renderImage: (path, alt, interactive) => {
        rendered.push({ path, alt, interactive });
        return createElement('span', { 'data-rendered-image': path, 'data-interactive': String(interactive) }, alt);
      },
    }));

    expect(rendered).toEqual([
      { path: './shots/after.png', alt: '清屏效果', interactive: true },
      { path: './diagrams/flow.svg', alt: '架构图', interactive: true },
      { path: './shots/thumb.png', alt: '缩略图', interactive: false },
    ]);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('hidden.png');
    expect(html).not.toContain('data:image/svg+xml');
    expect(html).not.toContain('javascript:');
    // 1 linked image button + 3 local file buttons (before.png, arch.svg, inline.webp)
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(4);
    expect(renderToStaticMarkup(createElement(MarkdownView, { text }))).not.toContain('<button');
  });

  it('encodes UTF-8 SVG bytes cleanly with bytesToBase64', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>清屏前对比</text></svg>';
    const encoded = bytesToBase64(new TextEncoder().encode(svg));
    expect(Buffer.from(encoded, 'base64').toString('utf-8')).toBe(svg);
  });

  it('wires local delivery preview in FocusTurnCard only for the active succeeded turn', () => {
    const task = makeTask({ activeRunId: 'run-2' });
    const run1 = makeRun({
      id: 'run-1',
      summary: '首轮结果 ![旧图](./old.png) [旧文件](./old.md)',
      createdAt: '2026-12-07T10:00:00.000Z',
    });
    const run2 = makeRun({
      id: 'run-2',
      summary: '已截好：\n\n![清屏效果](./after.png)\n\n对比查看：[清屏前](./before.png) · [报告](./report.md)',
      createdAt: '2026-12-07T10:03:00.000Z',
    });
    const events: TimelineEvent[] = [
      {
        id: 'delivery:run-1', taskId: task.id, runId: 'run-1', kind: 'delivery_card', sourceChannel: 'web',
        content: run1.summary!, externalMessageId: null, steerConsumedByRunId: null, metadata: {},
        createdAt: '2026-12-07T10:01:00.000Z',
      },
      {
        id: 'delivery:run-2', taskId: task.id, runId: 'run-2', kind: 'delivery_card', sourceChannel: 'web',
        content: run2.summary!, externalMessageId: null, steerConsumedByRunId: null, metadata: {},
        createdAt: '2026-12-07T10:04:00.000Z',
      },
    ];
    const detail: TaskDetailPayload = {
      task, runs: [run1, run2], events, artifacts: [], audit: [],
    };
    const turns = buildTaskTurns(task, detail);
    expect(turns[0]?.deliveryEventId).toBe('delivery:run-1');
    expect(turns[1]?.deliveryEventId).toBe('delivery:run-2');

    const supersededHtml = renderToStaticMarkup(createElement(FocusTurnCard, {
      taskId: task.id, turn: turns[0]!, activeRunId: task.activeRunId,
    }));
    expect(supersededHtml).not.toContain('aria-haspopup="dialog"');
    expect(supersededHtml).not.toContain('正在加载图片');

    const activeHtml = renderToStaticMarkup(createElement(FocusTurnCard, {
      taskId: task.id, turn: turns[1]!, activeRunId: task.activeRunId,
    }));
    expect(activeHtml).toContain('正在加载图片 清屏效果');
    expect(activeHtml.match(/aria-haspopup="dialog"/g)).toHaveLength(2);
  });
});
