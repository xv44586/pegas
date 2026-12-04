import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';

const maxResponseBytes = 1024 * 1024;
const privateAddresses = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) privateAddresses.addSubnet(network, prefix, 'ipv4');
const publicIPv6 = new BlockList();
publicIPv6.addSubnet('2000::', 3, 'ipv6');
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  privateAddresses.addSubnet(network, prefix, 'ipv6');
}

export function publicBrowserAddress(address: string, family: number) {
  if (family === 4) return !privateAddresses.check(address, 'ipv4');
  return family === 6 && publicIPv6.check(address, 'ipv6') && !privateAddresses.check(address, 'ipv6');
}

export function playwrightPageUrl(value: string) {
  if (value.length > 2_048) return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !url.hostname.includes('.')
        || isIP(url.hostname)) return;
    url.hash = '';
    return url;
  } catch {
    return;
  }
}

type PageResult = { location: string } | { body: Buffer; contentType: string };

async function download(url: URL, signal: AbortSignal, cookie?: string): Promise<PageResult> {
  const addresses = await lookup(url.hostname, { all: true });
  const target = addresses[0];
  if (!target || !addresses.every(({ address, family }) => publicBrowserAddress(address, family))) {
    throw new Error('Page target did not resolve to public addresses.');
  }
  signal.throwIfAborted();
  // Pass the inspected IP to HTTPS without a second DNS lookup. TLS still verifies url.hostname.
  return new Promise((resolve, reject) => {
    const req = get(url, {
      agent: false, family: target.family, signal,
      lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
      headers: { accept: 'text/html, text/plain;q=0.8', ...(cookie ? { cookie } : {}) },
    }, (response) => {
      response.on('error', reject);
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.destroy();
        resolve({ location: response.headers.location });
        return;
      }
      const contentType = response.headers['content-type'] ?? '';
      if (status !== 200 || !/^text\/(html|plain)(\s*;|$)/i.test(contentType) || response.headers['content-encoding']) {
        response.destroy();
        reject(new Error('Page did not return supported HTML or text.'));
        return;
      }
      const content: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) response.destroy(new Error('Page exceeded the size limit.'));
        else content.push(chunk);
      });
      response.once('end', () => resolve({ contentType, body: Buffer.concat(content, size) }));
    });
    req.once('error', reject);
  });
}

export async function fetchPlaywrightPage(value: string, pages: ReadonlySet<string>, signal: AbortSignal,
  credentials?: (url: URL) => Promise<string>) {
  let url = playwrightPageUrl(value);
  const origin = url?.origin;
  for (let redirects = 0; redirects <= 3; redirects++) {
    signal.throwIfAborted();
    if (!url || !pages.has(url.href)) throw new Error('Page has not been authorized.');
    if (credentials && url.origin !== origin) throw new Error('A signed-in page cannot redirect to a different origin.');
    const cookie = await credentials?.(url);
    signal.throwIfAborted();
    const result = await download(url, signal, cookie);
    if ('body' in result) return result;
    url = playwrightPageUrl(new URL(result.location, url).href);
  }
  throw new Error('Page exceeded the redirect limit.');
}
