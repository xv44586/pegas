import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { TaskSchema } from '../packages/contracts/src/index.js';

const executablePath = process.env.PEGAS_TEST_CHROMIUM;
const webRoot = new URL('../web/', import.meta.url);

it.skipIf(!executablePath)('opens the current task’s permission check and keeps it usable while native guidance waits', async () => {
  const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright') as typeof import('../server/node_modules/playwright');
  const vitePackage = createRequire(new URL('package.json', webRoot)).resolve('vite/package.json');
  const { createServer } = await import(new URL('dist/node/index.js', pathToFileURL(vitePackage)).href) as typeof import('../web/node_modules/vite');
  const vite = await createServer({ root: fileURLToPath(webRoot), server: { port: 0, host: '127.0.0.1' } });
  await vite.listen();
  try {
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
    try {
      const now = new Date().toISOString();
      const task = TaskSchema.parse({
        id: 'task-cua-setup', projectId: null, title: '检查计算器窗口', intent: '查看已打开的计算器',
        workspaceMode: { kind: 'none' }, workerProfile: 'general', executorId: 'pi',
        clarifiedGoal: null, mergedAt: null, reopenedCount: 0, upstreamTaskIds: [],
        status: 'failed', activeRunId: 'run-cua-current', createdAt: now, updatedAt: now,
      });
      let neededBy: string | undefined = 'run-cua-current';
      const staleIntent = '查看旧轮检查计算器的回执';
      const target = vite.resolvedUrls!.local[0]! + `?task=${task.id}`;
      const attachApi = (page: Awaited<ReturnType<typeof browser.newPage>>) => page.route('**/v1/**', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/v1/sse') return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
        if (path === '/v1/settings') {
          return route.fulfill({ json: { routingV3: true, executors: [], settings: { approvalPolicy: 'ask', hasApiKey: true, defaultExecutor: 'pi' } } });
        }
        if (path === '/v1/settings/telegram') {
          return route.fulfill({ json: { telegram: { enabled: false, hasBotToken: false, allowedUserId: '' } } });
        }
        if (path === '/v1/tasks/' + task.id) {
          const runId = neededBy;
          const detailTask = runId === 'run-cua-previous' ? { ...task, intent: staleIntent } : task;
          return route.fulfill({ json: { task: detailTask, cuaSetup: runId ? { runId } : undefined, runs: [], events: [], artifacts: [], audit: [] } });
        }
        return route.fulfill({ json: { tasks: [task], events: [], projects: [], items: [], approvals: [],
          snapshots: [], briefing: { yesterdaySpendUsd: 0 } } });
      });

      const local = await browser.newPage({ viewport: { width: 960, height: 690 } });
      local.setDefaultTimeout(5_000);
      const calls: string[] = [];
      let accessibility = false;
      let screenRecording = false;
      const status = () => ({ state: accessibility && screenRecording ? 'granted' : 'missing_permissions', version: '0.67.0', accessibility, screenRecording });
      const grantReply = Promise.withResolvers<ReturnType<typeof status>>();
      await local.exposeFunction('fixtureCuaSetupIpc', (channel: string) => {
        calls.push(channel);
        return channel === 'pegas:setup-grant' ? grantReply.promise : status();
      });
      await local.addInitScript(() => {
        const scope = window as Window & { fixtureCuaSetupIpc: (channel: string) => Promise<unknown>; pegasDesktop?: unknown };
        scope.pegasDesktop = {
          isDesktop: true, platform: 'darwin',
          setupDoctor: {
            status: () => scope.fixtureCuaSetupIpc('pegas:setup-status'),
            grant: () => scope.fixtureCuaSetupIpc('pegas:setup-grant'),
          },
        };
      });
      await attachApi(local);
      await local.goto(target, { waitUntil: 'domcontentloaded' });
      const check = local.getByRole('button', { name: '检查桌面操控权限' });
      await check.waitFor();
      expect(calls).toEqual([]);
      await check.press('Enter');
      const settings = local.getByRole('dialog', { name: '偏好设置' });
      await settings.getByRole('heading', { name: '桌面操控权限' }).waitFor();
      await settings.getByText('请在 macOS 系统设置中开启所缺的权限。').waitFor();
      expect(calls).toEqual(['pegas:setup-status']);
      await settings.getByRole('button', { name: '关闭设置' }).click();
      await settings.waitFor({ state: 'hidden' });
      await vi.waitFor(async () => expect(await check.evaluate(el => el === document.activeElement)).toBe(true));
      expect(new URL(local.url()).searchParams.get('task')).toBe(task.id);

      await check.click();
      const openGuide = settings.getByRole('button', { name: '打开授权引导' });
      const recheck = settings.getByRole('button', { name: '重新检查权限' });
      const initialCheck = settings.getByText('请在 macOS 系统设置中开启所缺的权限。');
      const grantedStatus = settings.getByText('CuaDriver 的两项系统权限已授权。');
      await openGuide.waitFor();
      expect(calls.every(channel => channel === 'pegas:setup-status')).toBe(true);
      await openGuide.click();
      await vi.waitFor(() => expect(calls.at(-1)).toBe('pegas:setup-grant'));

      accessibility = true;
      await recheck.click();
      await settings.getByText('已授权', { exact: true }).waitFor();
      expect(calls.at(-1)).toBe('pegas:setup-status');
      expect(await settings.getByText('待授权', { exact: true }).count()).toBe(1);

      // Not Now closes the native panel without settling the driver's CLI.
      const returnToPegas = () => local.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      const beforeDismissal = calls.length;
      await returnToPegas();
      await vi.waitFor(() => expect(calls.slice(beforeDismissal)).toEqual(['pegas:setup-status']));
      await initialCheck.waitFor();
      expect(await settings.getByRole('button', { name: '正在引导授权…' }).count()).toBe(0);
      await openGuide.waitFor();

      const staleGrantStatus = status();
      screenRecording = true;
      await returnToPegas();
      await grantedStatus.waitFor();

      const beforeGrantReply = calls.length;
      grantReply.resolve(staleGrantStatus);
      await vi.waitFor(() => expect(calls.slice(beforeGrantReply)).toEqual(['pegas:setup-status']));
      await grantedStatus.waitFor();
      await local.keyboard.press('Escape');
      await settings.waitFor({ state: 'hidden' });
      await vi.waitFor(async () => expect(await check.evaluate(el => el === document.activeElement)).toBe(true));

      // Recheck the existing entry before introducing another page's focus events.
      neededBy = undefined;
      await check.press('Enter');
      await check.waitFor({ state: 'hidden' });
      expect(await settings.count()).toBe(0);
      expect(calls.filter(channel => channel === 'pegas:setup-grant')).toHaveLength(1);

      neededBy = 'run-cua-previous';
      await local.reload({ waitUntil: 'domcontentloaded' });
      await local.getByText(staleIntent, { exact: true }).first().waitFor();
      expect(await check.count()).toBe(0);

      neededBy = 'run-cua-current';
      const web = await browser.newPage();
      await attachApi(web);
      await web.goto(target, { waitUntil: 'domcontentloaded' });
      await web.getByText(/请在运行 Pegas 的本机桌面检查/).waitFor();
      expect(await web.getByRole('button', { name: '检查桌面操控权限' }).count()).toBe(0);
    } finally { await browser.close(); }
  } finally { await vite.close(); }
}, 30_000);
