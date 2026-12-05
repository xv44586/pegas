import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';

const executablePath = process.env.PEGAS_TEST_CHROMIUM;
const webRoot = new URL('../web/', import.meta.url);

it.skipIf(!executablePath)('waits for confirmed permissions before sending the composer draft', async () => {
  const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright') as typeof import('../server/node_modules/playwright');
  const vitePackage = createRequire(new URL('package.json', webRoot)).resolve('vite/package.json');
  const { createServer } = await import(new URL('dist/node/index.js', pathToFileURL(vitePackage)).href) as typeof import('../web/node_modules/vite');
  const vite = await createServer({ root: fileURLToPath(webRoot), server: { port: 0, host: '127.0.0.1' } });
  await vite.listen();
  try {
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5_000);
      let policy = 'ask';
      const messages: string[] = [];
      const saves: Array<{ approvalPolicy: string; finish: (success: boolean) => void }> = [];
      const settings = () => ({ routingV3: true, executors: [], settings: { approvalPolicy: policy, hasApiKey: true, defaultExecutor: 'pi' } });
      await page.route('**/v1/**', async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const reply = (json: object, status = 200) => route.fulfill({ json, status });
        if (path === '/v1/settings') {
          if (request.method() === 'GET') return reply(settings());
          const { approvalPolicy } = request.postDataJSON();
          const success = await new Promise<boolean>(finish => saves.push({ approvalPolicy, finish }));
          if (!success) return reply({ error: { message: 'Fixture refused the save' } }, 503);
          policy = approvalPolicy;
          return reply(settings());
        }
        if (path === '/v1/messages' && request.method() === 'POST') {
          messages.push(policy);
          return reply({ route: 'chat', reply: 'Fixture reply' });
        }
        if (path === '/v1/sse') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
        return reply({ projects: [], tasks: [], events: [], approvals: [], items: [], desks: [],
          briefing: { yesterdaySpendUsd: 0 }, snapshots: [] });
      });
      const base = vite.resolvedUrls?.local[0];
      expect(base).toBeTruthy();
      const pageErrors: string[] = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      await page.goto(base!, { waitUntil: 'domcontentloaded', timeout: 12_000 });
      const input = page.getByRole('textbox', { name: '对话输入' });
      const send = page.getByRole('button', { name: '发送消息' });
      await input.waitFor().catch(async () => {
        throw new Error(`Composer did not load: ${[...pageErrors, await page.locator('body').innerText()].join('\n')}`);
      });
      await input.fill('保留这条草稿');
      const chooseReadOnly = async () => {
        await page.getByRole('button', { name: '常规审批', exact: true }).click();
        await page.getByRole('button', { name: /只读探索/ }).click();
      };
      await chooseReadOnly();
      await vi.waitFor(() => expect(saves).toHaveLength(1));
      expect(saves[0]?.approvalPolicy).toBe('read_only');
      await send.evaluate(button => button.closest('form')?.requestSubmit());
      await input.press('Enter');
      expect(await send.isDisabled()).toBe(true);
      expect(await input.inputValue()).toBe('保留这条草稿');
      expect(messages).toEqual([]);
      saves[0]!.finish(false);
      await page.getByText(/权限档位保存失败/).waitFor();
      await input.press('Enter');
      expect(await send.isDisabled()).toBe(true);
      expect(await input.inputValue()).toBe('保留这条草稿');
      expect(messages).toEqual([]);

      await chooseReadOnly();
      await vi.waitFor(() => expect(saves).toHaveLength(2));
      saves[1]!.finish(true);
      await page.getByRole('button', { name: '只读探索', exact: true }).waitFor();
      await send.click();
      await vi.waitFor(() => expect(messages).toEqual(['read_only']));
    } finally {
      await browser.close();
    }
  } finally {
    await vite.close();
  }
}, 30_000);
