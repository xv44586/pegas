import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { expect, it, vi } from 'vitest';

const executablePath = process.env.PEGAS_TEST_CHROMIUM;
const webRoot = new URL('../web/', import.meta.url);
const at = '2026-12-01T10:05:00.000Z';
const task: Task = {
  id: 'task-editor', projectId: null, title: '编辑事项', intent: '补边界条件', clarifiedGoal: null,
  workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard', executorId: 'pi',
  status: 'completed', mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], activeRunId: 'run-editor',
  createdAt: at, updatedAt: at,
};
const successor: Task = { ...task, id: 'task-followup', title: '后续核对事项', activeRunId: 'run-followup' };

async function withComposer(
  scenario: boolean | 'successor' | 'running-conversation' | 'legacy-conversation' | 'legacy-archive' | 'retired-desk',
  test: (fixture: {
    page: import('../server/node_modules/playwright').Page;
    browser: import('../server/node_modules/playwright').BrowserContext;
    requests: Array<{ text: string; taskId?: string }>;
    apiPaths: string[];
    finishRequest(): void;
    deliver(): Promise<void>;
  }) => Promise<void>,
) {
  const focused = scenario === true || scenario === 'successor' || scenario === 'legacy-archive';
  const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright') as typeof import('../server/node_modules/playwright');
  const vitePackage = createRequire(new URL('package.json', webRoot)).resolve('vite/package.json');
  const { createServer } = await import(new URL('dist/node/index.js', pathToFileURL(vitePackage)).href) as typeof import('../web/node_modules/vite');
  const vite = await createServer({ root: fileURLToPath(webRoot), server: { port: 0, host: '127.0.0.1' } });
  await vite.listen();
  try {
    const chrome = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
    const hold = Promise.withResolvers<void>();
    const connection = Promise.withResolvers<void>();
    const delivery = Promise.withResolvers<void>();
    try {
      const browser = await chrome.newContext({ viewport: { width: 900, height: 640 } });
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      if (scenario === 'retired-desk') {
        await page.addInitScript(() => history.replaceState({ pegasTaskLocation: { view: 'desk' } }, ''));
      }
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      let events: TimelineEvent[] = focused ? [] : Array.from({ length: 30 }, (_, index) => ({
        id: 'history-' + index, taskId: null, runId: null, sourceChannel: 'web', externalMessageId: null,
        kind: 'user_message', content: '主对话历史消息 ' + index, steerConsumedByRunId: null, metadata: {},
        createdAt: new Date(Date.parse(at) - (30 - index) * 1000).toISOString(),
      }));
      const opened: Task = scenario === 'successor' ? { ...task, mergedAt: at }
        : scenario === 'running-conversation' ? { ...task, status: 'running' } : task;
      const requests: Array<{ text: string; taskId?: string }> = [];
      const apiPaths: string[] = [];
      await page.route('**/v1/**', async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        apiPaths.push(path);
        const reply = (json: object) => route.fulfill({ json });
        if (path === '/v1/settings') return reply({ routingV3: scenario !== 'legacy-conversation' && scenario !== 'legacy-archive' && scenario !== 'retired-desk', executors: [],
          settings: { approvalPolicy: 'ask', hasApiKey: true, defaultExecutor: 'pi' } });
        if (path === '/v1/timeline') return reply({ events });
        if (path === '/v1/tasks/' + task.id) return reply({ task: opened, events: [], runs: [], artifacts: [], audit: [] });
        if (path === '/v1/tasks/' + successor.id) return reply({ task: successor, events: [], runs: [], artifacts: [], audit: [] });
        if (request.method() === 'POST') requests.push(request.postDataJSON());
        if (path === '/v1/messages' && request.method() === 'POST') {
          if (focused) await hold.promise;
          return reply(focused ? { route: 'task', task: scenario === 'successor' ? successor : task, queued: true }
            : { route: 'chat', reply: '已收到。' });
        }
        if (path === '/v1/sse') {
          connection.resolve();
          await delivery.promise;
          return route.fulfill({ status: 200, contentType: 'text/event-stream',
            body: `retry: 60000\n\ndata: ${JSON.stringify({ type: 'timeline_updated', eventId: 'delivery-editor', taskId: task.id })}\n\n` });
        }
        return reply({ projects: [], tasks: [opened], events: [], approvals: [], items: [],
          briefing: { yesterdaySpendUsd: 0, waitingCount: 0, runningCount: 0, byProject: [] }, snapshots: [] });
      });
      const base = vite.resolvedUrls!.local[0]!;
      await page.goto(focused ? base + '?task=' + task.id : base, { waitUntil: 'domcontentloaded' });
      await test({ page, browser, requests, apiPaths, finishRequest: hold.resolve, deliver: async () => {
        await connection.promise;
        events = [...events, { id: 'delivery-editor', taskId: task.id, runId: task.activeRunId, sourceChannel: 'web',
          externalMessageId: null, kind: 'delivery_card', content: '后台校验完成', steerConsumedByRunId: null,
          metadata: {}, createdAt: at }];
        delivery.resolve();
      } });
      expect(errors).toEqual([]);
    } finally {
      hold.resolve();
      delivery.resolve();
      await chrome.close();
    }
  } finally {
    await vite.close();
  }
}

it.skipIf(!executablePath)('opens chat from a retired Desk entry without fetching Desk data', async () => {
  await withComposer('retired-desk', async ({ page, apiPaths }) => {
    await page.getByRole('textbox', { name: '对话输入' }).waitFor();
    const nav = page.getByRole('navigation', { name: '主导航' });
    expect(await nav.getByRole('button').allTextContents()).toEqual(['对话', '收件箱', '任务']);
    await page.getByRole('button', { name: /全局检索/ }).click();
    const commands = page.getByRole('dialog', { name: '全局检索与快捷跳转' });
    await commands.waitFor();
    expect(await commands.getByText('书桌', { exact: true }).count()).toBe(0);
    expect(apiPaths.some(path => path.startsWith('/v1/desks'))).toBe(false);
  });
}, 30_000);

it.skipIf(!executablePath)('clears the conversation, receives new content and restores history with upward gestures', async () => {
  await withComposer('running-conversation', async ({ page, requests, deliver }) => {
    const history = page.getByText('主对话历史消息 0', { exact: true });
    await history.waitFor();
    await page.getByRole('button', { name: '插话干预' }).click();
    const input = page.getByRole('textbox', { name: '对话输入' });
    await input.fill('开始下一段对话');
    const clear = page.getByRole('button', { name: '清屏', exact: true });
    await clear.click();
    await history.waitFor({ state: 'hidden' });
    expect(await page.getByTestId('composer-target-chip').count()).toBe(0);
    expect(await input.inputValue()).toBe('开始下一段对话');
    expect(requests).toEqual([]);
    await deliver();
    await page.getByRole('article', { name: '交付回执' }).waitFor();
    expect(await history.count()).toBe(0);
    const region = page.getByRole('region', { name: '对话记录' });
    await region.evaluate(node => { node.scrollTop = 0; });
    await region.dispatchEvent('wheel', { deltaY: -100 });
    await history.waitFor();
    await clear.click();
    await clear.click();
    expect(await history.count()).toBe(0);
    await page.getByRole('button', { name: /查看更早对话/ }).click();
    await history.waitFor();
    await clear.click();
    await region.focus();
    await region.press('ArrowUp');
    await history.waitFor();
    await clear.click();
    await region.evaluate(node => {
      for (const [type, clientY] of [['touchstart', 100], ['touchmove', 160]] as const) {
        node.dispatchEvent(new TouchEvent(type, { bubbles: true,
          touches: [new Touch({ identifier: 1, target: node, clientY })] }));
      }
    });
    await history.waitFor();
    await clear.click();
    await input.press('Enter');
    await vi.waitFor(() => expect(requests).toEqual([expect.objectContaining({ text: '开始下一段对话' })]));
    expect(requests[0]?.taskId).toBeUndefined();
  });
}, 30_000);

it.skipIf(!executablePath)('targets a running task without loading its earlier start event', async () => {
  await withComposer('running-conversation', async ({ page, requests }) => {
    await page.getByTestId('live-run-card').getByText('执行中', { exact: true }).waitFor();
    const focusTask = page.getByRole('button', { name: '插话干预' });
    await focusTask.waitFor();
    const target = page.getByTestId('composer-target-chip');
    expect(await target.count()).toBe(0);
    await focusTask.click();
    expect(await target.innerText()).toContain('插话至：编辑事项');
    await page.getByRole('button', { name: '取消定向绑定' }).click();
    await target.waitFor({ state: 'hidden' });

    await focusTask.click();
    await page.getByRole('combobox', { name: '运行中跟进模式' }).selectOption('append');
    const input = page.getByRole('textbox', { name: '对话输入' });
    await input.fill('本轮结束后补边界检查');
    await input.press('Enter');
    await vi.waitFor(() => expect(requests).toEqual([expect.objectContaining({
      text: '本轮结束后补边界检查', taskId: task.id, expectedRunId: task.activeRunId, deliveryIntent: 'append',
    })]));
    await target.waitFor({ state: 'hidden' });
  });
}, 30_000);

it.skipIf(!executablePath).each([
  { mode: 'legacy', scenario: 'legacy-conversation' },
  { mode: 'V3', scenario: false },
] as const)('keeps a retired Team command editable in $mode and offers no Team completion', async ({ scenario }) => {
  await withComposer(scenario, async ({ page, requests }) => {
    const input = page.getByRole('textbox', { name: '对话输入' });
    await input.fill('/');
    await page.getByText('/tasks', { exact: true }).waitFor();
    expect(await page.getByText('/team', { exact: true }).count()).toBe(0);
    await input.fill('/team 检查交付');
    await input.press('Enter');
    await page.getByRole('status').filter({ hasText: '团队模式已下线' }).waitFor();
    expect(await input.inputValue()).toBe('/team 检查交付');
    expect(requests).toEqual([]);
    await input.fill('检查交付');
    await input.press('Enter');
    await vi.waitFor(() => expect(requests).toEqual([expect.objectContaining({ text: '检查交付' })]));
  });
}, 30_000);

it.skipIf(!executablePath)('keeps the retired Team command editable in a focused task', async () => {
  await withComposer(true, async ({ page, requests }) => {
    const input = page.getByRole('textbox', { name: '事项指令' });
    await input.fill('/team 检查交付');
    await input.press('Enter');
    await page.getByRole('status').filter({ hasText: '团队模式已下线' }).waitFor();
    expect(await input.inputValue()).toBe('/team 检查交付');
    expect(requests).toEqual([]);
  });
}, 30_000);

it.skipIf(!executablePath)('keeps the retired Team command editable in the legacy archive composer', async () => {
  await withComposer('legacy-archive', async ({ page, requests }) => {
    await page.getByRole('button', { name: '完整档案' }).click();
    const archive = page.getByRole('dialog', { name: /单事完整档案/ });
    const input = archive.getByPlaceholder('针对此任务继续追问或退回修改…');
    await input.fill('/team 检查交付');
    await input.press('Enter');
    await archive.getByRole('status').filter({ hasText: '团队模式已下线' }).waitFor();
    expect(await input.inputValue()).toBe('/team 检查交付');
    expect(requests).toEqual([]);
  });
}, 30_000);

it.skipIf(!executablePath)('keeps the composing input focused when a background delivery appears', async () => {
  await withComposer(false, async ({ page, browser, requests, deliver }) => {
    const input = page.getByRole('textbox', { name: '对话输入' });
    const history = page.getByText('主对话历史消息 0', { exact: true });
    await input.focus();
    const cdp = await browser.newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
    expect(await input.inputValue()).toBe('nihao');
    const readingPosition = await history.evaluate(async node => {
      const container = node.closest('.overflow-y-auto')!;
      container.scrollTop = 200;
      await new Promise<void>(done => requestAnimationFrame(() => done()));
      return node.getBoundingClientRect().top;
    });
    const selection = () => input.evaluate((field: HTMLTextAreaElement) => [field.selectionStart, field.selectionEnd]);
    const composingSelection = await selection();
    await deliver();
    await page.getByRole('article', { name: '交付回执' }).waitFor();
    expect(await input.evaluate(field => field === document.activeElement)).toBe(true);
    expect(await input.inputValue()).toBe('nihao');
    expect(await selection()).toEqual(composingSelection);
    expect(await history.evaluate(node => node.getBoundingClientRect().top)).toBe(readingPosition);
    await cdp.send('Input.insertText', { text: '你好' });
    expect(await input.inputValue()).toBe('你好');
    expect(requests).toEqual([]);
    const canceled = await input.evaluate(field => !field.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', keyCode: 229, bubbles: true, cancelable: true,
    })));
    expect(canceled).toBe(true);
    expect(requests).toEqual([]);
    await input.press('Shift+Enter');
    expect(await input.inputValue()).toBe('你好\n');
    await input.press('Enter');
    await vi.waitFor(() => expect(requests.map(row => row.text)).toEqual(['你好']));
  });
}, 30_000);

it.skipIf(!executablePath)('keeps a new task draft when an earlier instruction is acknowledged', async () => {
  await withComposer(true, async ({ page, browser, requests, finishRequest }) => {
    const input = page.getByRole('textbox', { name: '事项指令' });
    await input.fill('先检查原有规则');
    await input.press('Enter');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({ text: '先检查原有规则', taskId: task.id });
    await input.fill('');
    const cdp = await browser.newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'diercao', selectionStart: 7, selectionEnd: 7 });
    expect(await input.inputValue()).toBe('diercao');
    finishRequest();
    await page.getByText('已排队。', { exact: true }).waitFor();
    expect(await input.inputValue()).toBe('diercao');
    expect(await input.evaluate(field => field === document.activeElement)).toBe(true);
    await cdp.send('Input.insertText', { text: '第二稿' });
    expect(await input.inputValue()).toBe('第二稿');
    expect(requests).toHaveLength(1);
  });
}, 30_000);

it.skipIf(!executablePath)('keeps task composition and key repeats out of the send path', async () => {
  await withComposer(true, async ({ page, requests, finishRequest }) => {
    const input = page.getByRole('textbox', { name: '事项指令' });
    await input.fill('提交前继续选词');
    await input.evaluate(field => {
      field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
      field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, repeat: true, bubbles: true, cancelable: true }));
    });
    expect(await page.getByRole('button', { name: '发送', exact: true }).isEnabled()).toBe(true);
    expect(requests).toEqual([]);
    finishRequest();
    await input.press('Enter');
    await vi.waitFor(() => expect(requests.map(row => row.text)).toEqual(['提交前继续选词']));
  });
}, 30_000);

it.skipIf(!executablePath)('still opens the successor after acknowledgement when the original draft is untouched', async () => {
  await withComposer('successor', async ({ page, requests, finishRequest }) => {
    const input = page.getByRole('textbox', { name: '后续事项的执行要求' });
    await input.fill('另开事项核对表格');
    await input.press('Enter');
    await vi.waitFor(() => expect(requests.map(row => row.text)).toEqual(['另开事项核对表格']));
    finishRequest();
    await page.getByRole('heading', { name: successor.title }).waitFor();
    expect(new URL(page.url()).searchParams.get('task')).toBe(successor.id);
  });
}, 30_000);

it.skipIf(!executablePath)('lets the user choose when to open a successor while editing a newer draft', async () => {
  await withComposer('successor', async ({ page, requests, finishRequest }) => {
    const input = page.getByRole('textbox', { name: '后续事项的执行要求' });
    await input.fill('先创建一次后续核对');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await vi.waitFor(() => expect(requests.map(row => row.text)).toEqual(['先创建一次后续核对']));
    await input.fill('重新书写同一句也属于一份新草稿');
    await input.fill('先创建一次后续核对');
    finishRequest();
    const open = page.getByRole('button', { name: '打开后续事项' });
    await open.waitFor();
    expect(new URL(page.url()).searchParams.get('task')).toBe(task.id);
    expect(await input.inputValue()).toBe('先创建一次后续核对');
    expect(await input.evaluate(field => field === document.activeElement)).toBe(true);
    await open.click();
    await page.getByRole('heading', { name: successor.title }).waitFor();
    expect(new URL(page.url()).searchParams.get('task')).toBe(successor.id);
  });
}, 30_000);
