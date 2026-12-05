import type { BrowserContext } from 'playwright';
import { fetchPlaywrightPage } from './playwright-page-policy.js';

// Chromium accepts legacy names such as express:sess. Cookie-pair separators stay excluded.
const cookieName = /^[!#$%&'*+\-.:^_`|~\w]+$/;
const cookieValue = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

export async function scopedBrowserCookies(context: BrowserContext, target: URL) {
  const cookies = (await context.cookies(target.href)).filter(cookie => !cookie.partitionKey
    && (cookie.expires === -1 || cookie.expires > Date.now() / 1000) && cookieName.test(cookie.name) && cookieValue.test(cookie.value))
    .toSorted((left, right) => right.path.length - left.path.length);
  const header = cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
  if (!header) throw new Error('Open the Pegas browser on desktop to sign in.');
  if (Buffer.byteLength(header) > 16_384) throw new Error('The page credential exceeds the request limit.');
  return { header, cookies };
}

export async function readSignedInPage(context: BrowserContext, url: string, pages: string[], signal: AbortSignal, assertCurrent?: () => void) {
  const values = new Set<string>();
  const response = await fetchPlaywrightPage(url, new Set(pages), AbortSignal.any([signal, AbortSignal.timeout(9_000)]), {
    assertCurrent,
    async credentials(target) {
      const { header, cookies } = await scopedBrowserCookies(context, target);
      for (const { value } of cookies) if (value) values.add(value);
      return header;
    },
  });
  signal.throwIfAborted();
  assertCurrent?.();
  await context.route('**/*', route => route.abort('blockedbyclient'));
  const restored = context.pages();
  const page = await context.newPage();
  await Promise.all(restored.map(tab => tab.close()));
  const body = response.body.toString('utf8');
  const html = response.contentType.startsWith('text/plain')
    ? `<pre>${body.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</pre>` : body;
  // The opaque document origin prevents profile autofill and site storage from reaching the snapshot.
  await page.setContent(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">${html}`,
    { waitUntil: 'domcontentloaded', timeout: 5_000 });
  let result = await page.locator('body').ariaSnapshot({ timeout: 5_000 });
  if (page.url() !== 'about:blank') throw new Error('Authorized content is no longer displayed.');
  signal.throwIfAborted();
  const tokens = [...values].flatMap(value => [value, encodeURIComponent(value)])
    .sort((left, right) => right.length - left.length).map(value => value.replace(/[$.*+?^{}()|[\]\\]/g, '\\$&'));
  if (tokens.length) result = result.replace(new RegExp(tokens.join('|'), 'g'), '[redacted]');
  return result.slice(0, 12_000);
}
