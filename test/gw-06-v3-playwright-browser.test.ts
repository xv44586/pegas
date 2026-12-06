import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalMcpClient, ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { parseExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { ExternalMcpRun } from '../server/src/mcp/external-mcp-run.js';
import { ManagedMcpStdio } from '../server/src/mcp/managed-stdio.js';
import { fetchPlaywrightPage, publicBrowserAddress, playwrightPageUrl } from '../server/src/mcp/playwright-page-policy.js';
import { PlaywrightRuntime } from '../server/src/mcp/playwright-runtime.js';
import { PlaywrightTransport } from '../server/src/mcp/playwright-transport.js';
import { readSignedInPage, scopedBrowserCookies } from '../server/src/mcp/playwright-signed-in-read.js';

const live = () => {};
const signal = new AbortController().signal;
const origin = 'https://example.com';
const network = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));

vi.mock('node:dns/promises', async importOriginal => ({ ...await importOriginal<object>(), lookup: network.lookup }));
vi.mock('node:https', async importOriginal => ({ ...await importOriginal<object>(), get: network.get }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

beforeEach(() => {
  network.lookup.mockReset();
  network.get.mockReset();
});

function registry(pages: string[], profile = 'general') {
  return parseExternalMcpRegistry(JSON.stringify({
    version: 3,
    playwright: { pages },
    profiles: { [profile]: { mcp: ['pegas-playwright'] } },
  }));
}

describe('GW-06 managed browser capability', () => {
  it('waits for the Playwright install marker before accepting an unpacked Chromium executable', async () => {
    const requireServer = createRequire(new URL('../server/package.json', import.meta.url));
    const { chromium } = requireServer('playwright') as typeof import('../server/node_modules/playwright');
    const components = chromium.executablePath().split(sep);
    const bundleIndex = components.findLastIndex((part) => /^chromium-\d+$/.test(part));
    expect(bundleIndex).toBeGreaterThanOrEqual(0);
    const home = await mkdtemp(join(tmpdir(), 'chromium-cache-proof-'));
    const runtime = new PlaywrightRuntime(home);
    const executable = join(runtime.directory, ...components.slice(bundleIndex));
    try {
      await mkdir(dirname(executable), { recursive: true });
      await writeFile(executable, 'executable fixture', { mode: 0o700 });
      await expect(runtime.executable()).rejects.toThrow();
      const marker = join(runtime.directory, components[bundleIndex]!, 'INSTALLATION_COMPLETE');
      await mkdir(marker);
      await expect(runtime.executable()).rejects.toThrow('Chromium installation has not completed.');
      await rm(marker, { recursive: true });
      await writeFile(marker, '');
      await expect(runtime.executable()).resolves.toBe(executable);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each(['pegas-playwright', 'pegas-browser-profile'])('retires %s reads and replays when the live registry changes', async serverId => {
    const key = serverId === 'pegas-playwright' ? 'pages' : 'signedInPages';
    const configuration = (pages: string[], profile = 'general') => parseExternalMcpRegistry(JSON.stringify({
      version: 3, playwright: { [key]: pages }, profiles: { [profile]: { mcp: [serverId] } },
    }));
    const first = configuration([origin]);
    let current = first;
    const manager = new ExternalMcpManager();
    const scope = { runId: 'browser-registry', profile: 'general', reserve: live, assertRunning: live, markTainted: vi.fn() };
    const dispatch = vi.spyOn(manager, 'call').mockResolvedValue({ ok: true, content: 'Authorized page' });
    const run = new ExternalMcpRun(manager, first, scope, () => current);
    const call = (callId: string) => run.run({
      callId, tool: 'call_tool', args: { name: `${serverId}__read_page`, arguments: { url: origin } },
    }, live, signal);
    const find = (callId: string) => run.run({ callId, tool: 'find_tools', args: { query: 'page' } }, live, signal);
    try {
      await expect(call('first')).resolves.toMatchObject({ ok: true });
      current = configuration([origin + '/other']);
      await expect(find('changed')).resolves.toEqual({ ok: true, data: [] });
      await expect(call('first')).resolves.toMatchObject({ ok: false, message: expect.stringContaining('已变化') });
      await expect(call('removed-page')).resolves.toMatchObject({ ok: false });
      current = configuration([origin], 'other');
      await expect(call('removed-profile')).resolves.toMatchObject({ ok: false });
      expect(dispatch).toHaveBeenCalledOnce();
      current = first;
      dispatch.mockImplementationOnce(async () => {
        current = configuration([]);
        return { ok: true, content: 'Unreturned observation' };
      });
      await expect(call('in-flight')).resolves.toMatchObject({ ok: false });
      expect(scope.markTainted).toHaveBeenCalledOnce();
    } finally {
      await manager.close();
    }
  });

  it('requires both exact HTTPS pages and an explicit profile grant', async () => {
    const runtime = new PlaywrightRuntime('/missing-pegas-browser-fixture');
    const executable = vi.spyOn(runtime, 'executable').mockRejectedValue(new Error('Not installed'));
    const manager = new ExternalMcpManager(runtime);
    const scope = { runId: 'browser-run', profile: 'general', reserve: live, assertRunning: live, markTainted: vi.fn() };
    expect(new ExternalMcpRun(manager, registry(['http://example.com']), scope).available).toBe(false);
    expect(new ExternalMcpRun(manager, registry([origin], 'other'), scope).available).toBe(false);
    const run = new ExternalMcpRun(manager, registry([origin]), scope);
    await expect(run.run({ callId: 'discover', tool: 'find_tools', args: { query: 'page' } }, live, signal))
      .resolves.toMatchObject({ ok: true, data: [{ name: 'pegas-playwright__read_page' }] });
    const read = (callId: string, url: string, extras = {}) => run.run({
      callId, tool: 'call_tool', args: { name: 'pegas-playwright__read_page', arguments: { url, ...extras } },
    }, live, signal);
    await expect(read('wrong-origin', 'https://other.example.com')).resolves.toMatchObject({ ok: false });
    await expect(read('wrong-path', origin + '/other')).resolves.toMatchObject({ ok: false });
    await expect(read('wrong-query', origin + '/?operation=update')).resolves.toMatchObject({ ok: false });
    await expect(read('extra-args', origin, { filename: 'outside.html' })).resolves.toMatchObject({ ok: false });
    expect(executable).not.toHaveBeenCalled();
    await expect(read('missing-runtime', origin)).resolves.toMatchObject({ ok: false, message: expect.stringContaining('Install') });
    expect(executable).toHaveBeenCalledOnce();
    expect(manager.hasRun(scope.runId)).toBe(false);
    expect(scope.markTainted).not.toHaveBeenCalled();
    expect(runtime.directory).toBe(join('/missing-pegas-browser-fixture', 'runtime', 'playwright'));
    await manager.close();
  });

  it('rejects non-public destinations and normalizes the authorized page URL', () => {
    for (const value of ['file:///etc/hosts', 'https://127.0.0.1', 'https://[::1]', 'https://localhost',
      'https://example.com:8443', 'https://user@example.com', 'http://example.com']) {
      expect(playwrightPageUrl(value)).toBeUndefined();
    }
    expect(playwrightPageUrl('https://example.com/a#anchor')?.href).toBe('https://example.com/a');
    for (const address of ['10.2.3.4', '127.0.0.1', '169.254.169.254', '172.20.5.6', '192.168.1.1', '224.0.0.1']) {
      expect(publicBrowserAddress(address, 4)).toBe(false);
    }
    for (const address of ['::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1', '2002::1']) {
      expect(publicBrowserAddress(address, 6)).toBe(false);
    }
    expect(publicBrowserAddress('1.1.1.1', 4)).toBe(true);
    expect(publicBrowserAddress('2606:4700:4700::1111', 6)).toBe(true);
  });

  it('pins the inspected address to TLS and reauthorizes each redirect before resolving DNS', async () => {
    const page = origin + '/start';
    const redirectedPage = 'https://example.net/final';
    const addresses = [{ address: '1.1.1.1', family: 4 }];
    const connected: string[] = [];
    network.lookup.mockResolvedValue(addresses);
    network.get.mockImplementation((url, options, receive) => {
      options.lookup(url.hostname, { family: 4 }, (error: Error | null, address: string) => {
        expect(error).toBeNull();
        connected.push(address);
      });
      const response = Object.assign(new EventEmitter(), {
        statusCode: url.href === page ? 302 : 200,
        headers: url.href === page ? { location: redirectedPage } : { 'content-type': 'text/html' },
        destroy: vi.fn(),
      });
      receive(response);
      if (response.statusCode === 200) {
        response.emit('data', Buffer.from('<h1>Allowed</h1>'));
        response.emit('end');
      }
      return new EventEmitter();
    });

    await expect(fetchPlaywrightPage(page, new Set([page]), signal)).rejects.toThrow('not been authorized');
    expect(network.lookup.mock.calls).toEqual([['example.com', { all: true }]]);
    expect(connected).toEqual(['1.1.1.1']);

    network.lookup.mockResolvedValueOnce(addresses).mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    await expect(fetchPlaywrightPage(page, new Set([page, redirectedPage]), signal)).rejects.toThrow('public addresses');
    expect(connected).toEqual(['1.1.1.1', '1.1.1.1']);

    const result = await fetchPlaywrightPage(page, new Set([page, redirectedPage]), signal);
    expect(result.body.toString()).toBe('<h1>Allowed</h1>');
    expect(connected).toEqual(Array(4).fill('1.1.1.1'));
  });

  it('scopes credentialed navigation to its original origin even when the redirect URL is registered', async () => {
    const original = origin + '/home';
    const target = 'https://example.net/registered';
    const credential = vi.fn().mockResolvedValue('session=fixture');
    network.lookup.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
    network.get.mockImplementation((_url, _options, receive) => {
      receive(Object.assign(new EventEmitter(), { statusCode: 302, headers: { location: target }, destroy: vi.fn() }));
      return new EventEmitter();
    });
    await expect(fetchPlaywrightPage(original, new Set([original, target]), signal, { credentials: credential }))
      .rejects.toThrow('different origin');
    expect(credential).toHaveBeenCalledOnce();
    expect(network.get).toHaveBeenCalledOnce();
    expect(network.get.mock.calls[0]?.[1].headers.cookie).toBe('session=fixture');
  });

  it('rechecks a signed-in page grant after DNS and before sending its cookies', async () => {
    let allowed = true;
    network.lookup.mockImplementationOnce(async () => {
      allowed = false;
      return [{ address: '1.1.1.1', family: 4 }];
    });
    const context = { cookies: vi.fn(async () => [{ name: 'fixture', value: 'local-test-cookie', path: '/', expires: -1 }]) };
    const assertCurrent = () => { if (!allowed) throw new Error('Page grant withdrawn'); };
    await expect(readSignedInPage(context as never, origin, [origin + '/'], signal, assertCurrent)).rejects.toThrow('Page grant withdrawn');
    expect(context.cookies).toHaveBeenCalledOnce();
    expect(network.get).not.toHaveBeenCalled();
  });

  it('cancels a signed-in read while the browser is still retrieving credentials', async () => {
    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    const cookies = Promise.withResolvers<unknown[]>();
    const context = { cookies: () => { started.resolve(); return cookies.promise; } };
    const read = readSignedInPage(context as never, origin, [origin + '/'], abort.signal);
    try {
      await started.promise;
      abort.abort(new Error('Read cancelled while retrieving credentials'));
      await expect(Promise.race([
        read, delay(100).then(() => { throw new Error('The signed-in read did not settle'); }),
      ])).rejects.toThrow('Read cancelled while retrieving credentials');
    } finally {
      cookies.resolve([{ name: 'session', value: 'late-session', path: '/', expires: -1 }]);
      await read.catch(() => {});
    }
    expect(network.get).not.toHaveBeenCalled();
  });

  it('uses only applicable unpartitioned credentials and removes reflected values from the snapshot', async () => {
    const page = origin + '/account';
    const cookie = { name: 'session', value: 'fixture+secret', expires: -1, path: '/account' };
    const cookies = vi.fn().mockResolvedValue([
      cookie,
      { ...cookie, name: 'partitioned', partitionKey: 'https://example.net' },
      { ...cookie, name: 'expired', expires: 1 },
    ]);
    const context = {
      cookies, route: vi.fn(), pages: () => [], newPage: async () => ({
        setContent: vi.fn(), url: () => 'about:blank',
        locator: () => ({ ariaSnapshot: async () => 'Welcome fixture+secret and fixture%2Bsecret' }),
      }),
    } as unknown as Parameters<typeof readSignedInPage>[0];
    network.lookup.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
    network.get.mockImplementation((_url, _options, receive) => {
      const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: { 'content-type': 'text/html' } });
      receive(response);
      response.emit('data', Buffer.from('<h1>Welcome</h1>'));
      response.emit('end');
      return new EventEmitter();
    });
    await expect(readSignedInPage(context, page, [page], signal)).resolves.toBe('Welcome [redacted] and [redacted]');
    expect(cookies).toHaveBeenCalledWith(page);
    expect(network.get.mock.calls[0]?.[1].headers.cookie).toBe('session=fixture+secret');
  });

  it('keeps browser-accepted colon names and only serializes complete cookie pairs', async () => {
    const session = { name: 'express:sess', value: 'session-fixture', path: '/', expires: -1 };
    const signature = { ...session, name: 'express:sess.sig', value: 'signature-fixture' };
    const cookies = vi.fn().mockResolvedValue([
      session, signature, { ...session, name: 'invalid;name' }, { ...session, name: 'invalid=name' },
      { ...session, name: 'invalid\nname' }, { ...session, name: 'invalid-value', value: 'two;values' },
    ]);
    const target = new URL(origin + '/account');
    await expect(scopedBrowserCookies({ cookies } as never, target)).resolves.toEqual({
      cookies: [session, signature],
      header: 'express:sess=session-fixture; express:sess.sig=signature-fixture',
    });
    expect(cookies).toHaveBeenCalledWith(target.href);
  });

  it.skipIf(process.platform === 'win32')('confirms stdio exit after a transient process-group EPERM', async () => {
    const transport = new ManagedMcpStdio(process.execPath, ['-e', 'process.stdin.resume()']);
    await transport.start();
    expect(transport.pgid).toBeTypeOf('number');
    const group = -transport.pgid!;
    const kill = process.kill.bind(process);
    let denied = false;
    const guard = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === group && signal === 0 && !denied) {
        denied = true;
        throw Object.assign(new Error('Transient process-group permission'), { code: 'EPERM' });
      }
      return kill(pid, signal);
    });
    try {
      await transport.close();
      expect(denied).toBe(true);
      expect(() => kill(group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      guard.mockRestore();
    }
  });

  it('contains overlapping MCP initialization timeout and transport shutdown failure', async () => {
    const cannotConfirmExit = new Error('Transport did not confirm exit');
    const transport = {
      start: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockRejectedValue(cannotConfirmExit),
    };
    const client = new ExternalMcpClient({ name: 'Pegas test', version: '0.0.0' });
    await expect(client.connect(transport, { timeout: 10 })).rejects.toThrow('timed out');
    expect(transport.close).toHaveBeenCalledOnce();
    await expect(transport.close()).rejects.toBe(cannotConfirmExit);
  });

  it.skipIf(process.platform === 'win32')('retries stdio file cleanup without touching an already retired process group', async () => {
    const proxy = new ManagedMcpStdio(process.execPath, ['-e', 'process.stdin.resume()']);
    await proxy.start();
    const group = -proxy.pgid!;
    const kill = process.kill.bind(process);
    vi.mocked(rm).mockRejectedValueOnce(new Error('Temporary home cleanup failed'));
    await expect(proxy.close()).rejects.toThrow('Temporary home cleanup failed');
    expect(() => kill(group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    const staleSignals: unknown[] = [];
    const reused = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === group) { staleSignals.push(signal); return true; }
      return kill(pid, signal);
    });
    try {
      await proxy.close();
      expect(staleSignals).toEqual([]);
    } finally {
      reused.mockRestore();
      await proxy.close();
    }
  });

  it.each([false, true])('retries a partial anonymous browser shutdown without reopening (home failure: %s)', async homeFailure => {
    const runtime = new PlaywrightRuntime('/fixture-browser');
    const launch = Promise.withResolvers<Awaited<ReturnType<PlaywrightRuntime['launchReadOnly']>>>();
    vi.spyOn(runtime, 'launchReadOnly').mockReturnValue(launch.promise);
    const child = { exitCode: null as number | null, signalCode: null };
    const close = vi.fn(async () => { child.exitCode = 0; });
    const kill = vi.fn(async () => { child.exitCode = 0; });
    const browser = Object.assign(new EventEmitter(), { process: () => child, close, kill });
    const cleanup = { closeEgress: vi.fn(), removeHome: vi.fn(async () => {}) };
    if (homeFailure) cleanup.removeHome.mockRejectedValueOnce(new Error('Browser home cleanup failed'));
    else {
      close.mockRejectedValue(new Error('No shutdown response'));
      kill.mockRejectedValueOnce(new Error('First stop could not confirm exit'));
    }
    const transport = new PlaywrightTransport(runtime, [origin]);
    const starting = transport.start();
    const firstStop = transport.close();
    launch.resolve({ browser: browser as never, ...cleanup });
    await starting;
    await expect(firstStop).rejects.toThrow(homeFailure ? 'Browser home cleanup failed' : 'Could not confirm Playwright stopped');
    expect(cleanup.removeHome).toHaveBeenCalledTimes(homeFailure ? 1 : 0);
    await transport.close();
    expect(cleanup.removeHome).toHaveBeenCalledTimes(homeFailure ? 2 : 1);
    expect(browser.close).toHaveBeenCalledTimes(homeFailure ? 1 : 2);
    expect(browser.kill).toHaveBeenCalledTimes(homeFailure ? 0 : 2);
    expect(transport.processGroups()).toEqual([]);
    expect(() => transport.start()).toThrow('cannot start twice');
  });

  it.each([
    ['gzip', (buf: Buffer) => gzipSync(buf)],
    ['deflate', (buf: Buffer) => deflateSync(buf)],
    ['br', (buf: Buffer) => brotliCompressSync(buf)],
    ['identity', (buf: Buffer) => buf],
  ] as const)('decompresses %s-encoded pages and advertises accept-encoding', async (encoding, encode) => {
    const page = origin + `/encoded-${encoding}`;
    const payload = Buffer.from(`<h1>Compressed with ${encoding}</h1>`);
    network.lookup.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
    network.get.mockImplementation((_url, _options, receive) => {
      const response = Object.assign(new PassThrough(), {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': encoding },
      });
      receive(response);
      response.end(encode(payload));
      return new EventEmitter();
    });

    const result = await fetchPlaywrightPage(page, new Set([page]), signal);
    expect(result.body.toString('utf8')).toBe(`<h1>Compressed with ${encoding}</h1>`);
    expect(network.get.mock.calls[0]?.[1].headers['accept-encoding']).toBe('gzip, deflate, br');
  });

  it.each(['zstd', 'gzip, br'])('rejects unsupported content-encoding %s', async (encoding) => {
    const page = origin + '/unsupported-encoding';
    network.lookup.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
    network.get.mockImplementation((_url, _options, receive) => {
      const response = Object.assign(new PassThrough(), {
        statusCode: 200,
        headers: { 'content-type': 'text/html', 'content-encoding': encoding },
      });
      receive(response);
      return new EventEmitter();
    });

    await expect(fetchPlaywrightPage(page, new Set([page]), signal))
      .rejects.toThrow('Page did not return supported HTML or text.');
  });

  it.each([
    ['gzip', (buf: Buffer) => gzipSync(buf)],
    ['deflate', (buf: Buffer) => deflateSync(buf)],
    ['br', (buf: Buffer) => brotliCompressSync(buf)],
  ] as const)('rejects %s zip-bomb payloads that expand beyond the 1 MiB response limit', async (encoding, encode) => {
    const page = origin + `/zip-bomb-${encoding}`;
    // 4 MiB of repeated ASCII compresses to a few KB but would amplify past maxResponseBytes in one chunk without maxOutputLength.
    const bomb = encode(Buffer.alloc(4 * 1024 * 1024, 0x61));
    expect(bomb.length).toBeLessThan(64 * 1024);
    let upstream: PassThrough | undefined;
    network.lookup.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
    network.get.mockImplementation((_url, _options, receive) => {
      const response = Object.assign(new PassThrough(), {
        statusCode: 200,
        headers: { 'content-type': 'text/plain', 'content-encoding': encoding },
      });
      upstream = response;
      receive(response);
      response.end(bomb);
      return new EventEmitter();
    });

    await expect(fetchPlaywrightPage(page, new Set([page]), signal))
      .rejects.toThrow('Page exceeded the size limit.');
    expect(upstream?.destroyed).toBe(true);
  });

  it('rejects uncompressed responses exceeding the 1 MiB response limit', async () => {
    const page = origin + '/oversized-plain';
    network.lookup.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
    network.get.mockImplementation((_url, _options, receive) => {
      const response = Object.assign(new PassThrough(), {
        statusCode: 200,
        headers: { 'content-type': 'text/plain' },
      });
      receive(response);
      response.end(Buffer.alloc(1024 * 1024 + 1, 0x61));
      return new EventEmitter();
    });

    await expect(fetchPlaywrightPage(page, new Set([page]), signal))
      .rejects.toThrow('Page exceeded the size limit.');
  });
});
