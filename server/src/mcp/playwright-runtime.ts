import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserServer } from 'playwright';

const require = createRequire(import.meta.url);
const startTimeoutMs = 3_500;

export class PlaywrightRuntime {
  readonly directory: string;
  #installing?: Promise<void>;

  constructor(homeDir: string) {
    this.directory = resolve(homeDir, 'runtime', 'playwright');
  }

  async executable() {
    const { chromium } = await import('playwright');
    // Keep the pinned package's platform-specific bundle path, but use Pegas' own cache.
    const components = chromium.executablePath().split(sep);
    const bundle = components.findLastIndex(component => /^chromium-\d+$/.test(component));
    if (bundle < 0) throw new Error('Unrecognized Chromium runtime layout.');
    const path = join(this.directory, ...components.slice(bundle));
    await access(path, constants.X_OK);
    return path;
  }

  install() {
    this.#installing ??= this.#install().finally(() => { this.#installing = undefined; });
    return this.#installing;
  }

  async #install() {
    try {
      await this.executable();
      return;
    } catch {
      // The CLI installs the missing or inaccessible pinned executable.
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const cli = join(dirname(require.resolve('@playwright/mcp/package.json')), 'cli.js');
    const env = {
      PATH: process.platform === 'win32' ? process.env.SystemRoot : '/usr/bin:/bin',
      SystemRoot: process.env.SystemRoot,
      HOME: this.directory,
      USERPROFILE: this.directory,
      PLAYWRIGHT_BROWSERS_PATH: this.directory,
      ELECTRON_RUN_AS_NODE: process.versions.electron ? '1' : undefined,
    };
    const child = spawn(process.execPath, [cli, 'install-browser', 'chromium', '--no-shell'], {
      env, cwd: this.directory, stdio: 'ignore',
    });
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.once('exit', code => {
        if (code === 0) resolve();
        else reject(new Error('Pegas could not install its browser runtime.'));
      });
    });
    await this.executable();
  }

  async launchReadOnly() {
    const { chromium } = await import('playwright');
    const executablePath = await this.executable();
    const browserHome = await mkdtemp(join(tmpdir(), 'pegas-chromium-'));
    const egress = createServer(socket => socket.destroy()).listen(0, '127.0.0.1');
    try {
      await once(egress, 'listening');
      const address = egress.address();
      if (!address || typeof address === 'string') throw new Error('Missing the browser egress listener.');
      const browser = await chromium.launchServer({
        executablePath,
        headless: true,
        chromiumSandbox: true,
        host: '127.0.0.1',
        timeout: startTimeoutMs,
        env: {
          HOME: browserHome, USERPROFILE: browserHome, TMPDIR: browserHome, TEMP: browserHome,
          PATH: process.platform === 'win32' ? process.env.SystemRoot : '/usr/bin:/bin',
          SystemRoot: process.env.SystemRoot,
        },
        proxy: { server: `http://127.0.0.1:${address.port}`, bypass: '<-loopback>' },
        // Only Pegas may supply a page response. Disable browser paths that can bypass an HTTP proxy.
        args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      });
      return { browser, closeEgress: () => egress.close(), removeHome: () => rm(browserHome, { recursive: true, force: true }) };
    } catch (error) {
      egress.close();
      await rm(browserHome, { recursive: true, force: true });
      throw error;
    }
  }
}

export async function stopPlaywrightBrowser(browser: BrowserServer) {
  const child = browser.process();
  let closed = false;
  const close = browser.close().then(() => { closed = true; }, () => {});
  await Promise.race([close, delay(650, undefined, { ref: false })]);
  if (!closed) await browser.kill();
  if (child.exitCode === null && child.signalCode === null) throw new Error('Could not confirm Chromium stopped.');
  if (child.pid && process.platform !== 'win32') {
    for (const signal of [0, 'SIGKILL', 0] as const) {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') return;
        if (code !== 'EPERM') throw error;
      }
      await delay(200);
    }
    throw new Error('Could not confirm the Chromium process group stopped.');
  }
}
