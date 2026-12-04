import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalMcpClient, ExternalMcpManager } from '../server/src/mcp/external-mcp-manager.js';
import { parseExternalMcpRegistry } from '../server/src/mcp/external-mcp-registry.js';
import { ExternalMcpRun } from '../server/src/mcp/external-mcp-run.js';
import { ManagedMcpStdio } from '../server/src/mcp/managed-stdio.js';
import { fetchPlaywrightPage, publicBrowserAddress, playwrightPageUrl } from '../server/src/mcp/playwright-page-policy.js';
import { PlaywrightRuntime } from '../server/src/mcp/playwright-runtime.js';

const live = () => {};
const signal = new AbortController().signal;
const origin = 'https://example.com';
const network = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));

vi.mock('node:dns/promises', async importOriginal => ({ ...await importOriginal<object>(), lookup: network.lookup }));
vi.mock('node:https', async importOriginal => ({ ...await importOriginal<object>(), get: network.get }));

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
});
