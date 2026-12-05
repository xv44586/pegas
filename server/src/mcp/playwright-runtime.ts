import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserServer } from 'playwright';
import { confirmProcessGroupStopped, processGroupExists } from '../executor/process-group.js';
export { processGroupExists as browserGroupExists, confirmProcessGroupStopped as confirmBrowserGroupStopped } from '../executor/process-group.js';

const require = createRequire(import.meta.url);
const startTimeoutMs = 3_500;

export class PlaywrightRuntime {
  readonly directory: string;
  #installing?: Promise<void>;
  #installerAbort?: AbortController;

  constructor(homeDir: string) {
    this.directory = resolve(homeDir, 'runtime', 'playwright');
  }

  get installing() { return this.#installing !== undefined; }

  async executable() {
    const { chromium } = await import('playwright');
    // Keep the pinned package's platform-specific bundle path, but use Pegas' own cache.
    const components = chromium.executablePath().split(sep);
    const bundle = components.findLastIndex(component => /^chromium-\d+$/.test(component));
    if (bundle < 0) throw new Error('Unrecognized Chromium runtime layout.');
    const path = join(this.directory, ...components.slice(bundle));
    const marker = await stat(join(this.directory, components[bundle]!, 'INSTALLATION_COMPLETE'));
    if (!marker.isFile()) throw new Error('Chromium installation has not completed.');
    await access(path, constants.X_OK);
    return path;
  }

  install(signal?: AbortSignal) {
    if (!this.#installing) {
      this.#installerAbort = new AbortController();
      const controller = this.#installerAbort;
      const active = AbortSignal.any([controller.signal, AbortSignal.timeout(175_000), ...(signal ? [signal] : [])]);
      this.#installing = this.#install(active).finally(() => {
        this.#installerAbort = undefined;
        this.#installing = undefined;
      });
    }
    return this.#installing;
  }

  cancelInstallation() {
    this.#installerAbort?.abort();
    return this.#installing?.catch(() => {
      // The installation caller reports errors. Shutdown only needs the installer to exit.
    });
  }

  async #install(signal: AbortSignal) {
    signal.throwIfAborted();
    try {
      await this.executable();
      return;
    } catch {
      // The CLI installs the missing or inaccessible pinned executable.
    }
    signal.throwIfAborted();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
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
      env, cwd: this.directory, stdio: 'ignore', signal,
    });
    let forceTimer: NodeJS.Timeout | undefined;
    const forceOnAbort = () => {
      forceTimer = setTimeout(() => child.kill('SIGKILL'), 950).unref();
    };
    signal.addEventListener('abort', forceOnAbort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        child.on('error', error => {
          if (!child.pid) reject(error);
        });
        child.once('exit', code => {
          if (signal.aborted) reject(signal.reason);
          else if (code === 0) resolve();
          else reject(new Error('Pegas could not install its browser runtime.'));
        });
      });
    } finally {
      clearTimeout(forceTimer);
      signal.removeEventListener('abort', forceOnAbort);
    }
    await this.executable();
  }

  async launchReadOnly() {
    const { chromium } = await import('playwright');
    const executablePath = await this.executable();
    const { options, closeEgress, removeHome } = await browserEnvironment(true);
    try {
      const browser = await chromium.launchServer({ ...options, executablePath, headless: true, host: '127.0.0.1' });
      return { browser, closeEgress, removeHome };
    } catch (error) {
      closeEgress();
      await removeHome();
      throw error;
    }
  }

  async launchProfile(directory: string, interactive: boolean) {
    const { chromium } = await import('playwright');
    const executablePath = await this.executable();
    const { options, closeEgress, removeHome } = await browserEnvironment(!interactive, true);
    const cleanup = async () => {
      closeEgress();
      await removeHome();
    };
    try {
      const context = await chromium.launchPersistentContext(directory, {
        ...options, executablePath, headless: !interactive,
        // Both owners of the profile use the browser's normal operating-system credential store.
        ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
        javaScriptEnabled: interactive, serviceWorkers: interactive ? 'allow' : 'block', acceptDownloads: false,
        // Restore session cookies across the handoff. The offline Worker starts with an opaque page
        // so Chromium cannot also restore a cached site tab before Playwright applies its page policy.
        args: [...options.args, '--disable-background-mode', '--disable-sync', '--restore-last-session',
          ...(interactive ? [] : ['--app=data:,'])],
      });
      return { context, cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
}

async function browserEnvironment(offline: boolean, desktopSession = false) {
  const browserHome = await mkdtemp(join(tmpdir(), 'pegas-chromium-'));
  const egress = offline ? createServer(socket => socket.destroy()).listen(0, '127.0.0.1') : undefined;
  const removeHome = () => rm(browserHome, { recursive: true, force: true });
  const closeEgress = () => egress?.close();
  try {
    if (egress) await once(egress, 'listening');
    const address = egress?.address();
    const proxy = address && typeof address !== 'string' ? { server: `http://127.0.0.1:${address.port}`, bypass: '<-loopback>' } : undefined;
    if (offline && !proxy) throw new Error('Missing the browser egress listener.');
    const usesMacKeychain = desktopSession && process.platform === 'darwin';
    const options = {
      chromiumSandbox: true,
      timeout: startTimeoutMs,
      env: {
        // For the managed macOS profile, let the OS resolve the user's Keychain.
        ...(usesMacKeychain ? {} : { HOME: browserHome, USERPROFILE: browserHome }),
        TMPDIR: browserHome, TEMP: browserHome,
        PATH: process.platform === 'win32' ? process.env.SystemRoot : '/usr/bin:/bin',
        SystemRoot: process.env.SystemRoot,
        ...(desktopSession && {
          DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
          XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        }),
      },
      proxy,
      args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    };
    return { options, closeEgress, removeHome };
  } catch (error) {
    closeEgress();
    await removeHome();
    throw error;
  }
}

export async function stopPlaywrightBrowser(browser: BrowserServer, retry: boolean) {
  const child = browser.process();
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (!retry || !exited()) {
    let closed = false;
    const close = browser.close().then(() => { closed = true; }, () => {});
    await Promise.race([close, delay(650, undefined, { ref: false })]);
    if (!closed && (!retry || !exited())) await browser.kill();
  }
  if (!exited()) throw new Error('Could not confirm Chromium stopped.');
  if (child.pid && process.platform !== 'win32') {
    if (!retry) await confirmProcessGroupStopped(child.pid);
    else if (processGroupExists(child.pid)) throw new Error('Could not verify the old Chromium group stopped.');
  }
}
