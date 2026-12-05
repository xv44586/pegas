import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';

const executablePath = process.env.PEGAS_TEST_CHROMIUM;
const webRoot = new URL('../web/', import.meta.url);

it.skipIf(!executablePath)('keeps the composer policy and model controls separate from read-only Pi health', async () => {
  const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright') as typeof import('../server/node_modules/playwright');
  const vitePackage = createRequire(new URL('package.json', webRoot)).resolve('vite/package.json');
  const { createServer } = await import(new URL('dist/node/index.js', pathToFileURL(vitePackage)).href) as typeof import('../web/node_modules/vite');
  const vite = await createServer({ root: fileURLToPath(webRoot), server: { port: 0, host: '127.0.0.1' } });
  await vite.listen();
  try {
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      let policy = 'ask';
      let piState: 'unavailable' | 'available' | 'unreported' = 'unavailable';
      const patches: unknown[] = [];
      const modelTests: unknown[] = [];
      const provider = { id: 'default', name: '本地测试渠道', protocol: 'openai-chat', baseUrl: 'https://example.invalid/v1',
        hasApiKey: false, apiKeyMasked: '', authMode: 'none', defaultModel: 'fixture-model', models: [], enabled: true };
      const settings = () => {
        const executors: Array<{ id: string; ok: boolean; detail?: string }> = [{ id: 'builtin', ok: true }];
        if (piState === 'available') executors.push({ id: 'pi', ok: true });
        if (piState === 'unavailable') executors.push({ id: 'pi', ok: false, detail: 'V3 Pi RPC requires Pi 1.7.0.' });
        return {
          routingV3: false,
          executors,
          settings: { approvalPolicy: policy, hasApiKey: true, defaultExecutor: 'pi', providers: [provider], activeChatProviderId: 'default' },
        };
      };
      await page.route('**/v1/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const reply = (json: object) => route.fulfill({ json });
        if (path === '/v1/settings') {
          if (request.method() === 'PUT') {
            const patch = request.postDataJSON();
            patches.push(patch);
            policy = patch.approvalPolicy ?? policy;
          }
          return reply(settings());
        }
        if (path === '/v1/settings/test-llm') {
          modelTests.push(request.postDataJSON());
          return reply({ ok: true, model: provider.defaultModel, latencyMs: 5, resolvedUrl: provider.baseUrl, reply: '连接测试成功' });
        }
        if (path === '/v1/sse') return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
        return reply({ projects: [], tasks: [], events: [], approvals: [], items: [], snapshots: [], briefing: { yesterdaySpendUsd: 0 } });
      });
      await page.goto(vite.resolvedUrls!.local[0]!, { waitUntil: 'domcontentloaded' });
      const input = page.getByRole('textbox', { name: '对话输入' });
      await input.fill('保留当前草稿');
      await page.getByRole('button', { name: /常规审批/ }).click();
      expect.soft(await page.getByText('默认执行器', { exact: true }).count()).toBe(0);
      expect.soft(await page.getByRole('button', { name: 'builtin', exact: true }).count()).toBe(0);
      await page.getByRole('button', { name: /只读探索/ }).click();
      await vi.waitFor(() => expect(patches).toEqual([{ approvalPolicy: 'read_only' }]));
      expect(await input.inputValue()).toBe('保留当前草稿');

      const preferences = page.getByRole('dialog', { name: '偏好设置' });
      const openModels = async () => {
        await page.getByRole('button', { name: /^设置/ }).click();
        await preferences.getByRole('button', { name: /模型与(?:执行器|运行状态)/ }).click();
      };
      await openModels();
      await preferences.getByText('V3 Pi RPC requires Pi 1.7.0.').waitFor();
      expect.soft(await preferences.getByText(/默认执行器/).count()).toBe(0);
      expect.soft(await preferences.getByRole('button', { name: /Pi.*未安装/i }).count()).toBe(0);
      expect.soft(await preferences.getByText('Pi 运行时', { exact: true }).count()).toBe(1);
      expect.soft(await preferences.getByRole('status').filter({ hasText: /^不可用$/ }).count()).toBe(1);
      await preferences.getByRole('button', { name: '测试当前渠道连通性' }).click();
      await vi.waitFor(() => expect(modelTests).toEqual([expect.objectContaining({ model: provider.defaultModel, providerId: provider.id })]));
      await preferences.getByText('连接测试成功').waitFor();
      await preferences.getByRole('button', { name: '关闭设置' }).click();
      piState = 'available';
      await openModels();
      await vi.waitFor(async () => expect(await preferences.getByRole('status').filter({ hasText: /^可用$/ }).count()).toBe(1));
      await preferences.getByRole('button', { name: '关闭设置' }).click();
      piState = 'unreported';
      await openModels();
      await vi.waitFor(async () => expect(await preferences.getByRole('status').filter({ hasText: /^未能确认$/ }).count()).toBe(1));
      expect(patches).toEqual([{ approvalPolicy: 'read_only' }]);
    } finally {
      await browser.close();
    }
  } finally {
    await vite.close();
  }
}, 30_000);
