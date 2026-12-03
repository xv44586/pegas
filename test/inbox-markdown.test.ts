import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { OutboxMessageRecord } from '@pegas/contracts';
import { MarkdownView } from '../web/src/components/MarkdownView.js';
import { inboxPreview } from '../web/src/components/studio/inbox-model.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');

describe('Inbox delivery Markdown', () => {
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

  it('summarizes actual delivery Markdown without showing heading marks or link targets', () => {
    const message = {
      summaryText: '任务完成：## 原样',
      payload: { markdown: '## 已完成并保持运行\n\n报告：**[打开](./报告.md)**，文件是 `报告.md`。' },
    } as OutboxMessageRecord;
    expect(inboxPreview(message)).toBe('已完成并保持运行 报告：打开，文件是 报告.md。');
  });
});
