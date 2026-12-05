import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

const executablePath = process.env.PEGAS_TEST_CHROMIUM;
const webRoot = new URL('../web/', import.meta.url);

it.skipIf(!executablePath)('submits Pi for projects created from the knowledge page', async () => {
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
      await page.route('**/v1/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/v1/sse') return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
        return route.fulfill({ json: {
          projects: [], tasks: [], events: [], approvals: [], items: [], snapshots: [], memories: [],
          briefing: { yesterdaySpendUsd: 0 }, routingV3: true, settings: { hasApiKey: true, approvalPolicy: 'ask', defaultExecutor: 'pi' },
        } });
      });
      await page.goto(vite.resolvedUrls!.local[0]!, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: '记忆与项目' }).click();
      await page.getByPlaceholder(/项目名称/).fill('V3 project');
      await page.getByPlaceholder(/本地主仓库路径/).fill('/fixture/project');
      const request = page.waitForRequest((candidate) => candidate.method() === 'POST' && new URL(candidate.url()).pathname === '/v1/projects');
      await page.getByRole('button', { name: '登记项目' }).click();
      expect((await request).postDataJSON()).toMatchObject({
        name: 'V3 project', defaultExecutor: 'pi', workspacePaths: [{ alias: 'main', path: '/fixture/project', isPrimary: true }],
      });
    } finally {
      await browser.close();
    }
  } finally {
    await vite.close();
  }
}, 30_000);
