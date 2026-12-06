import { lookup } from 'node:dns/promises';
import { get, request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { RegisteredBrowserForm } from './playwright-form-config.js';
import { waitForToolOperation } from './tool-operation.js';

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

async function publicTarget(url: URL, signal: AbortSignal) {
  const addresses = await waitForToolOperation(lookup(url.hostname, { all: true }), signal);
  const target = addresses[0];
  if (!target || !addresses.every(({ address, family }) => publicBrowserAddress(address, family))) {
    throw new Error('Page target did not resolve to public addresses.');
  }
  return target;
}

async function download(url: URL, signal: AbortSignal, cookie?: string, assertCurrent?: () => void): Promise<PageResult> {
  const target = await publicTarget(url, signal);
  signal.throwIfAborted();
  assertCurrent?.();
  // Pass the inspected IP to HTTPS without a second DNS lookup. TLS still verifies url.hostname.
  return new Promise((resolve, reject) => {
    const req = get(url, {
      agent: false, family: target.family, signal,
      lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
      headers: { accept: 'text/html, text/plain;q=0.8', 'accept-encoding': 'gzip, deflate, br', ...(cookie ? { cookie } : {}) },
    }, (response) => {
      let stream: typeof response | ReturnType<typeof createGunzip> | ReturnType<typeof createInflate> | ReturnType<typeof createBrotliDecompress> = response;
      const fail = (err: unknown) => {
        if (stream !== response) {
          response.destroy();
          stream.destroy();
        }
        const code = (err as NodeJS.ErrnoException | null)?.code;
        reject(code === 'ERR_BUFFER_TOO_LARGE' ? new Error('Page exceeded the size limit.') : err);
      };
      response.on('error', fail);
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.destroy();
        resolve({ location: response.headers.location });
        return;
      }
      const contentType = response.headers['content-type'] ?? '';
      const enc = (response.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (status !== 200 || !/^text\/(html|plain)(\s*;|$)/i.test(contentType)
          || (enc && enc !== 'identity' && enc !== 'gzip' && enc !== 'deflate' && enc !== 'br')) {
        response.destroy();
        reject(new Error('Page did not return supported HTML or text.'));
        return;
      }
      const zlibOptions = { maxOutputLength: maxResponseBytes + 1 };
      stream = enc === 'gzip' ? response.pipe(createGunzip(zlibOptions))
        : enc === 'deflate' ? response.pipe(createInflate(zlibOptions))
        : enc === 'br' ? response.pipe(createBrotliDecompress(zlibOptions))
        : response;
      if (stream !== response) stream.on('error', fail);
      const content: Buffer[] = [];
      let size = 0;
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          if (stream !== response) response.destroy();
          stream.destroy(new Error('Page exceeded the size limit.'));
        } else content.push(chunk);
      });
      stream.once('end', () => resolve({ contentType, body: Buffer.concat(content, size) }));
    });
    req.once('error', reject);
  });
}

export async function fetchPlaywrightPage(value: string, pages: ReadonlySet<string>, signal: AbortSignal,
  { credentials, redirectLimit = 3, assertCurrent }: {
    credentials?: (url: URL) => Promise<string>; redirectLimit?: number; assertCurrent?: () => void;
  } = {}) {
  let url = playwrightPageUrl(value);
  const origin = url?.origin;
  for (let redirects = 0; redirects <= redirectLimit; redirects++) {
    signal.throwIfAborted();
    if (!url || !pages.has(url.href)) throw new Error('Page has not been authorized.');
    if (credentials && url.origin !== origin) throw new Error('A signed-in page cannot redirect to a different origin.');
    assertCurrent?.();
    const cookie = credentials ? await waitForToolOperation(credentials(url), signal) : undefined;
    signal.throwIfAborted();
    const result = await download(url, signal, cookie, assertCurrent);
    if ('body' in result) return result;
    url = playwrightPageUrl(new URL(result.location, url).href);
  }
  throw new Error('Page exceeded the redirect limit.');
}

export async function postPlaywrightForm(form: RegisteredBrowserForm, body: Buffer, cookie: string,
  signal: AbortSignal, beforeDispatch: () => void) {
  const url = playwrightPageUrl(form.action);
  const page = playwrightPageUrl(form.page);
  if (!url || !page || url.origin !== page.origin || body.length > 32_768) throw new Error('Form request does not match the registered destination.');
  const target = await publicTarget(url, signal);
  signal.throwIfAborted();
  beforeDispatch();
  return new Promise<number>((resolve, reject) => {
    const req = request(url, {
      method: 'POST', agent: false, family: target.family, signal,
      lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
      headers: {
        'content-type': 'application/x-www-form-urlencoded', 'content-length': body.length,
        cookie, origin: page.origin, referer: page.href,
      },
    }, response => {
      const status = response.statusCode ?? 0;
      const redirect = response.headers.location;
      response.destroy();
      if (status !== form.accepted.status) return reject(new Error('The site did not confirm the form was accepted.'));
      if (form.accepted.status === 303) {
        try {
          if (!redirect || new URL(redirect, url).href !== form.accepted.location) throw new Error();
        } catch {
          return reject(new Error('The site did not confirm the registered form receipt.'));
        }
      }
      resolve(status);
    });
    req.once('error', reject);
    req.end(body);
  });
}
