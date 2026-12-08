import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import type { Task, TimelineEvent } from '../packages/contracts/src/index.js';

const executablePath = process.env.PEGAS_TEST_CHROMIUM;
it.skipIf(!executablePath)('drives V7 per-run receipts, pending decisions, queue pause, Session and schedule management from the Web shell', async () => {
  const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright') as typeof import('../server/node_modules/playwright');
  const root = new URL('../web/', import.meta.url);
  const vitePackage = createRequire(new URL('package.json', root)).resolve('vite/package.json');
  const { createServer } = await import(new URL('dist/node/index.js', pathToFileURL(vitePackage)).href) as typeof import('../web/node_modules/vite');
  const vite = await createServer({ root: fileURLToPath(root), server: { host: '127.0.0.1', port: 0 } });
  await vite.listen();
  try {
    const browser = await chromium.launch({ executablePath });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(6000);
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      const now = new Date().toISOString();
      const t: Task = { id: 'example', title: '校对索引', status: 'waiting_approval', intent: '校对索引', projectId: null,
        clarifiedGoal: null, workspaceMode: { kind: 'none' }, workerProfile: 'general', executorId: 'pi', executionMode: 'standard',
        activeRunId: 'current', reopenedCount: 0, upstreamTaskIds: [], mergedAt: null, createdAt: now, updatedAt: now };
      const queue = { ...t, id: 'queued', title: '下一事项', activeRunId: 'queue-run', status: 'queued' };
      const ev = (id: string, kind: TimelineEvent['kind'], runId: string | null, i: number, content: string) => ({
        id, kind, runId, content, taskId: runId ? t.id : null, sourceChannel: 'web', externalMessageId: null, metadata: {},
        steerConsumedByRunId: null, createdAt: new Date(Date.now() - (10 - i) * 1000).toISOString(),
      });
      const events = [ev('origin', 'user_message', 'old', 1, '第一轮来源'), ev('unrelated', 'user_message', null, 2, '其他话题'),
        ev('result-old', 'delivery_card', 'old', 3, '第一轮冻结结果'), ev('current-origin', 'user_message', 'current', 4, '第二轮请求')];
      let resolved = false;
      const writes: unknown[] = [];
      await page.route('**/v1/**', async route => {
        const path = new URL(route.request().url()).pathname;
        const send = (json: object) => route.fulfill({ json });
        if (path === '/v1/sse') return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
        if (path.endsWith('/resolve')) {
          writes.push(route.request().postDataJSON());
          resolved = true; t.status = 'running'; return send({ ok: true });
        }
        if (path === '/v1/settings') return send({ routingV3: true, settings: { hasApiKey: true, approvalPolicy: 'ask' } });
        if (path === '/v1/ops/emergency-stop') return send({ phase: 'stopped', message: '队列暂停中' });
        if (path === '/v1/tasks') return send({ tasks: [t, queue] });
        if (path === '/v1/timeline') return send({ events });
        if (path === '/v1/approvals') return send({ approvals: resolved ? [] : [{ id: 'run-command:a', taskId: t.id, runId: t.activeRunId,
          actionKind: 'system_change', summary: '运行命令', operationTool: 'run_command', payloadPreview: JSON.stringify({ tool: 'run_command', command: 'git status', cwd: '/example' }), payloadDigest: 'checked' }] });
        if (path.startsWith('/v1/tasks/')) return send({ task: path.endsWith(queue.id) ? queue : t, events: [], runs: [], artifacts: [], audit: [] });
        return send({ schedules: [], projects: [], snapshots: [], items: [], events: [], approvals: [], briefing: {} });
      });
      await page.goto(vite.resolvedUrls!.local[0]!, { waitUntil: 'domcontentloaded' });
      const dock = page.getByRole('region', { name: '待处理', exact: true });
      await dock.getByText('1 / 2', { exact: true }).waitFor();
      await page.getByRole('button', { name: /回复.*第一轮来源/ }).click();
      await page.getByRole('button', { name: /已完成 · 看结果/ }).click();
      expect(await page.getByRole('heading', { name: t.title }).count()).toBe(0);
      await dock.getByRole('button', { name: '下一个待处理' }).click();
      await dock.getByText(/队列已暂停/).waitFor();
      await page.getByRole('button', { name: /校对索引.*下方处理/ }).click();
      await dock.getByText('/example · git status').waitFor();
      await dock.getByRole('button', { name: '拒绝…' }).click();
      await dock.getByRole('textbox', { name: '拒绝备注' }).fill('暂缓');
      await dock.getByRole('button', { name: '取消', exact: true }).click();
      expect(writes).toEqual([]);
      await dock.getByRole('button', { name: '批准', exact: true }).click();
      await dock.getByText(/队列已暂停/).waitFor();
      expect(writes).toMatchObject([{ decision: 'approved', expectedPayloadDigest: 'checked' }]);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await dock.getByText(/队列已暂停/).waitFor();
      expect(await dock.getByRole('button', { name: '批准' }).count()).toBe(0);
      await dock.getByRole('button', { name: '详情 →' }).click();
      await page.getByRole('heading', { name: queue.title }).waitFor();
      await page.getByText(/Context 与详情/).click();
      await page.getByRole('button', { name: '关闭 Context' }).waitFor();
      await page.keyboard.press('Escape');
      expect(await page.getByRole('button', { name: '关闭 Context' }).count()).toBe(0);
      await page.getByRole('button', { name: '定时任务', exact: true }).click();
      await page.getByRole('tab', { name: '定时任务' }).waitFor();
      expect(await page.getByRole('tab', { name: '定时任务' }).getAttribute('aria-selected')).toBe('true');
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  } finally { await vite.close(); }
}, 30000);
