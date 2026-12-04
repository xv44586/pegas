import { createConnection } from '@playwright/mcp';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, type JSONRPCMessage, type RequestId } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'playwright';
import { fetchPlaywrightPage, playwrightPageUrl } from './playwright-page-policy.js';

const endpoint = process.env.PEGAS_PLAYWRIGHT_ENDPOINT;
if (!endpoint) throw new Error('Missing the managed Chromium endpoint.');
const pages = new Set(process.argv.slice(2));
let nextNavigation: string | undefined;
let expectedPage: string | undefined;

class PlaywrightStdio extends StdioServerTransport {
  readonly #snapshots = new Set<RequestId>();

  override async start() {
    const dispatch = this.onmessage;
    this.onmessage = (message: JSONRPCMessage) => {
      const request = CallToolRequestSchema.safeParse(message);
      if (request.success && request.data.params.name === 'browser_navigate') {
        const value = request.data.params.arguments?.url;
        const url = typeof value === 'string' && playwrightPageUrl(value);
        expectedPage = nextNavigation = url && pages.has(url.href) ? url.href : undefined;
      }
      if (request.success && request.data.params.name === 'browser_snapshot' && 'id' in message && message.id !== undefined) {
        this.#snapshots.add(message.id);
      }
      dispatch?.(message);
    };
    await super.start();
  }

  override send(message: JSONRPCMessage) {
    if ('id' in message && message.id !== undefined && this.#snapshots.delete(message.id) && 'result' in message
        && (!expectedPage || context.pages()[0]?.url() !== expectedPage)) {
      return super.send({
        ...message,
        result: { isError: true, content: [{ type: 'text', text: 'The authorized page is no longer displayed.' }] },
      });
    }
    return super.send(message);
  }
}

const browser = await chromium.connect(endpoint, { timeout: 2_000 });
const context = await browser.newContext({
  javaScriptEnabled: false, serviceWorkers: 'block', acceptDownloads: false,
});
await context.route('**/*', async (route) => {
  const request = route.request();
  if (request.method() !== 'GET' || !request.isNavigationRequest() || request.resourceType() !== 'document'
      || request.url() !== nextNavigation || request.frame().parentFrame()) {
    return route.abort('blockedbyclient');
  }
  nextNavigation = undefined;
  try {
    const page = await fetchPlaywrightPage(request.url(), pages, AbortSignal.timeout(9_000));
    await route.fulfill({ status: 200, ...page, headers: {
      'content-security-policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    } });
  } catch {
    await route.abort('blockedbyclient').catch(() => {
      // Closing Chromium can dispose the route before its rejection is sent.
    });
  }
});
const config = {
  codegen: 'none' as const,
  snapshot: { mode: 'none' as const },
  timeouts: { navigation: 12_000 },
};
const mcp = await createConnection(config, async () => context);
await mcp.connect(new PlaywrightStdio());
process.stdin.once('end', () => { void browser.close(); });
