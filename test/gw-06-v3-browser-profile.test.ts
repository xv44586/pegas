import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { access, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendBrowserSetup } from '../desktop/src/browser-setup.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { BrowserProfileBusy, browserProfileLeaseKey, PlaywrightProfile } from '../server/src/mcp/playwright-profile.js';
import { browserGroupExists, PlaywrightRuntime } from '../server/src/mcp/playwright-runtime.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';

type BrowserContext = Awaited<ReturnType<PlaywrightRuntime['launchProfile']>>['context'];

const directories: string[] = [];
const databases: TransactionManager[] = [];

async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'pegas-profile-test-'));
  directories.push(dir);
  return dir;
}

afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { force: true, recursive: true })));
});

function database(dir: string) {
  const db = new TransactionManager(join(dir, 'pegas.sqlite'));
  databases.push(db);
  return new OpsRepository(db);
}

function fakeChromium(runtime: PlaywrightRuntime, lingerAfterRemovingLock = 0) {
  const pids: number[] = [];
  vi.spyOn(runtime, 'launchProfile').mockImplementation(async directory => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    await once(child, 'spawn');
    const pid = child.pid;
    if (!pid) throw new Error('Test browser did not spawn.');
    pids.push(pid);
    const exited = once(child, 'exit');
    const lock = join(directory, 'SingletonLock');
    await symlink(`${hostname()}-${pid}`, lock);
    const context = Object.assign(new EventEmitter(), {
      browser: () => ({
        newBrowserCDPSession: async () => ({
          send: async () => ({ processInfo: [{ type: 'browser', id: pid }] }),
          detach: async () => {},
        }),
      }),
      async close() {
        if (lingerAfterRemovingLock) {
          await unlink(lock);
          setTimeout(() => child.kill(), lingerAfterRemovingLock);
        } else {
          child.kill();
          await exited;
          await unlink(lock);
        }
        this.emit('close');
      },
    }) as unknown as BrowserContext;
    return { context, cleanup: async () => {} };
  });
  return pids;
}

describe.skipIf(process.platform === 'win32')('GW-06 managed login profile', () => {
  it('bounds Worker startup and holds the profile until a pending launch settles', async () => {
    const dir = await home();
    const runtime = new PlaywrightRuntime(dir);
    const launch = Promise.withResolvers<Awaited<ReturnType<PlaywrightRuntime['launchProfile']>>>();
    vi.spyOn(runtime, 'launchProfile').mockReturnValue(launch.promise);
    const ops = database(dir);
    const profile = new PlaywrightProfile(dir, runtime, ops);
    const startup = new AbortController();
    const read = vi.fn(async () => 'must not be reached');
    const result = profile.use('slow-browser', new AbortController().signal, read, startup.signal);
    try {
      const expired = new Error('Initial browser startup expired');
      startup.abort(expired);
      await expect(result).rejects.toBe(expired);
      expect(read).not.toHaveBeenCalled();
      expect(ops.getKv(browserProfileLeaseKey)).not.toBeNull();
      await expect(profile.use('second-run', new AbortController().signal, read)).rejects.toBeInstanceOf(BrowserProfileBusy);
      launch.reject(new Error('The held launch never started Chromium'));
      await vi.waitFor(() => expect(profile.status()).toBe('idle'));
    } finally {
      launch.reject(new Error('Stop the fixture'));
      await profile.close();
    }
  });

  it('verifies and closes Chromium when its owned launch returns after the deadline', async () => {
    const dir = await home();
    const runtime = new PlaywrightRuntime(dir);
    const groups = fakeChromium(runtime);
    const startBrowser = vi.mocked(runtime.launchProfile).getMockImplementation()!;
    const continueLaunch = Promise.withResolvers<void>();
    vi.mocked(runtime.launchProfile).mockImplementation(async (...args) => {
      await continueLaunch.promise;
      return startBrowser(...args);
    });
    const ops = database(dir);
    const profile = new PlaywrightProfile(dir, runtime, ops);
    const startup = new AbortController();
    const read = vi.fn(async () => 'must not be reached');
    const result = profile.use('late-browser', new AbortController().signal, read, startup.signal);
    try {
      startup.abort(new Error('Initial browser startup expired'));
      await expect(result).rejects.toThrow('Initial browser startup expired');
      expect(ops.getKv(browserProfileLeaseKey)).not.toBeNull();
      continueLaunch.resolve();
      await vi.waitFor(() => expect(profile.status()).toBe('idle'));
      expect(groups).toHaveLength(1);
      expect(browserGroupExists(groups[0]!)).toBe(false);
      expect(read).not.toHaveBeenCalled();
    } finally {
      continueLaunch.resolve();
      await profile.close();
    }
  });

  it('does not start an installation after shutdown cancels a pending executable check', async () => {
    const dir = await home();
    const runtime = new PlaywrightRuntime(dir);
    let missing!: () => void;
    vi.spyOn(runtime, 'executable').mockImplementation(() => new Promise((_resolve, reject) => {
      missing = () => reject(new Error('Missing fixture browser'));
    }));
    const pending = expect(runtime.install()).rejects.toMatchObject({ name: 'AbortError' });
    const cancelled = runtime.cancelInstallation();
    missing();
    await pending;
    await cancelled;
    await expect(access(runtime.directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('hands off only after confirmed exit and stops only the Run that owns the profile', async () => {
    const dir = await home();
    const runtime = new PlaywrightRuntime(dir);
    const pids = fakeChromium(runtime);
    const profile = new PlaywrightProfile(dir, runtime, database(dir));
    try {
      await profile.openDesktop();
      expect(profile.status()).toBe('desktop');
      const contender = new PlaywrightProfile(dir, runtime, database(dir));
      expect(contender.status()).toBe('recovery_required');
      await expect(contender.openDesktop()).rejects.toBeInstanceOf(BrowserProfileBusy);
      await expect(profile.use('run-1', new AbortController().signal, async () => {})).rejects.toBeInstanceOf(BrowserProfileBusy);
      expect(pids).toHaveLength(1);
      await profile.finishDesktop();
      expect(browserGroupExists(pids[0]!)).toBe(false);
      expect(profile.status()).toBe('idle');

      let actionStarted!: () => void;
      const started = new Promise<void>(resolve => { actionStarted = resolve; });
      const reading = profile.use('run-1', new AbortController().signal, async (_browser, signal) => {
        actionStarted();
        await once(signal, 'abort');
      });
      await started;
      expect(profile.ownsRun('run-1')).toBe(true);
      await expect(profile.openDesktop()).rejects.toBeInstanceOf(BrowserProfileBusy);
      expect(profile.closeRun('other-run')).toBeUndefined();
      await profile.closeRun('run-1');
      await reading;
      expect(browserGroupExists(pids[1]!)).toBe(false);
      expect(profile.status()).toBe('idle');
    } finally {
      await profile.close();
    }
  });

  it('keeps the profile leased while a group exits after removing its singleton lock', async () => {
    const dir = await home();
    const runtime = new PlaywrightRuntime(dir);
    const pids = fakeChromium(runtime, 850);
    const ops = database(dir);
    const profile = new PlaywrightProfile(dir, runtime, ops);
    await profile.openDesktop();
    const stopped = expect(profile.finishDesktop()).resolves.toBeUndefined();
    expect(ops.getKv(browserProfileLeaseKey)).not.toBeNull();
    expect(profile.status()).toBe('stopping');
    expect(browserGroupExists(pids[0]!)).toBe(true);
    await stopped;
    expect(browserGroupExists(pids[0]!)).toBe(false);
    expect(ops.getKv(browserProfileLeaseKey)).toBeNull();
    await profile.close();
  });

  it('recovers a verified old process group after restart and keeps an unknown startup locked', async () => {
    const dir = await home();
    const child = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
    const [code] = await once(child, 'exit');
    expect(code).toBe(0);
    const ops = database(dir);
    const profile = new PlaywrightProfile(dir, new PlaywrightRuntime(dir), ops);
    ops.setKv(browserProfileLeaseKey, { token: 'unconfirmed', serverPid: child.pid });
    expect(profile.status()).toBe('recovery_required');
    await profile.finishDesktop();
    expect(ops.getKv(browserProfileLeaseKey)).toBeNull();
    ops.setKv(browserProfileLeaseKey, { token: 'confirmed', serverPid: child.pid, browserPid: child.pid });
    expect(profile.status()).toBe('idle');
    const runtime = new PlaywrightRuntime(dir);
    fakeChromium(runtime);
    const contenderA = new PlaywrightProfile(dir, runtime, database(dir));
    const contenderB = new PlaywrightProfile(dir, runtime, database(dir));
    try {
      await Promise.all([
        expect(contenderA.openDesktop()).resolves.toBeUndefined(),
        expect(contenderB.openDesktop()).rejects.toBeInstanceOf(BrowserProfileBusy),
      ]);
      expect(contenderA.status()).toBe('desktop');
    } finally {
      await contenderA.close();
      await contenderB.close();
    }
  });

  it('accepts only the desktop capability on the private socket', async () => {
    const dir = await home();
    const command = vi.fn().mockResolvedValue(undefined);
    const socketPath = join(dir, 'run-bridge.sock');
    const bridge = new LocalBridgeServer(socketPath, dir);
    bridge.setBrowserSetup('fixture-desktop-capability', command);
    try {
      await bridge.start();
      await expect(sendBrowserSetup(socketPath, 'fixture-run-capability', 'open')).rejects.toThrow('local desktop capability');
      expect(command).not.toHaveBeenCalled();
      await sendBrowserSetup(socketPath, 'fixture-desktop-capability', 'open');
      await sendBrowserSetup(socketPath, 'fixture-desktop-capability', 'finish');
      expect(command.mock.calls).toEqual([['open'], ['finish']]);
    } finally {
      await bridge.close();
    }
  });

  const chromium = process.env.PEGAS_TEST_CHROMIUM;
  it.skipIf(!chromium)('keeps real Chromium cookies across handoff without restoring the old page in the Worker', async () => {
    const dir = await home();
    const browser = join(dir, 'test-chromium');
    await symlink(resolve(chromium!), browser + '.target');
    // Keep the opt-in fixture off the user's screen and out of the OS credential store.
    await writeFile(browser, [
      '#!/bin/sh',
      'if [ -n "$HOME$USERPROFILE" ]; then echo override; else echo native; fi >> "$0.environment"',
      'exec "$(readlink "$0.target")" --headless=new --use-mock-keychain --password-store=basic "$@"',
      '',
    ].join('\n'), { mode: 0o700 });
    const runtime = new PlaywrightRuntime(dir);
    vi.spyOn(runtime, 'executable').mockResolvedValue(browser);
    const launch = vi.spyOn(runtime, 'launchProfile');
    const url = 'https://session-fixture.example.test/';
    const signal = new AbortController().signal;
    let visits = 0;
    const site = createServer((_req, res) => {
      visits++;
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'public, max-age=600' });
      res.end('<!doctype html><h1>Previous login tab</h1><script>document.title = "Previous script ran"</script>');
    }).listen(0, '127.0.0.1');
    await once(site, 'listening');
    const first = new PlaywrightProfile(dir, runtime, database(dir));
    const reopened = new PlaywrightProfile(dir, runtime, database(dir));
    try {
      await first.openDesktop();
      const { context } = await launch.mock.results[0]!.value;
      const initialPage = context.pages()[0] ?? await context.newPage();
      await initialPage.goto(`http://127.0.0.1:${(site.address() as AddressInfo).port}/`);
      expect(await initialPage.title()).toBe('Previous script ran');
      await context.addCookies([
        { url, name: 'session', value: 'signed-in-fixture', httpOnly: true, secure: true },
        { url, name: 'preference', value: 'compact', expires: Math.floor(Date.now() / 1000) + 600 },
      ]);
      expect(await context.cookies(url)).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'session', expires: -1, httpOnly: true }),
      ]));
      await first.finishDesktop();
      expect(first.status()).toBe('idle');
      await first.close();

      const visitsAfterSignIn = visits;
      await reopened.use('read', signal, async (context) => {
        const pages = context.pages();
        expect(pages.length).toBeGreaterThan(0);
        expect(pages.every(page => ['data:,', 'about:blank'].includes(page.url()))).toBe(true);
        expect(await context.cookies(url)).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: 'session', expires: -1, httpOnly: true }),
          expect.objectContaining({ name: 'preference', value: 'compact' }),
        ]));
        const fresh = await context.newPage();
        await Promise.all(pages.map(page => page.close()));
        await fresh.setContent('<p>Authorized document fixture</p>');
        expect(await fresh.locator('body').ariaSnapshot()).toContain('Authorized document fixture');
        await context.clearCookies({ name: 'session' });
      });
      await reopened.use('after-sign-out', signal, async (context) => {
        expect((await context.cookies(url)).map(({ name }) => name)).toEqual(['preference']);
      });
      expect(visits).toBe(visitsAfterSignIn);
      const environment = process.platform === 'darwin' ? 'native' : 'override';
      expect((await readFile(browser + '.environment', 'utf8')).trim().split('\n')).toEqual(Array(3).fill(environment));
      expect(reopened.status()).toBe('idle');
    } finally {
      try {
        await Promise.all([first.close(), reopened.close()]);
      } finally {
        site.closeAllConnections();
        await new Promise<void>((done) => site.close(() => done()));
      }
    }
  }, 20_000);
});
