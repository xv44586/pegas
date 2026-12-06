import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { CUA_DRIVER_APP, type DesktopActivity } from '@pegas/contracts';
import { approvalTaskUrl, cancelApprovalNavigation, createApprovalNotifier, isApprovalNavigationPending, openApprovalWindow, startDesktopApprovalNotifications, type NativeApprovalNotification } from './approval-notifications.js';
import { createDesktopControl, sendBrowserSetup, sendEmergencyControl } from './browser-setup.js';
import { configureLocalPiEnvironment } from './packaged-pi-runtime.js';
import { createSetupDoctor } from './setup-doctor.js';
import { startRendererServer } from './renderer-server.js';
import { formatTrayActivity, startTrayActivity } from './tray-activity.js';
import {
  appendDesktopLog,
  inheritLoginShellPath,
  isAllowedNavigationUrl,
  loadRendererPort,
  loadWindowBounds,
  resolveDesktopEndpoint,
  saveRendererPort,
  saveWindowBounds,
  validateWindowBounds,
  waitForLocalBackend,
  type DisplayWorkArea,
  type WindowBounds,
} from './shell-helpers.js';

type ElectronProcess = NodeJS.Process & { resourcesPath?: string };

interface ElectronEvent {
  preventDefault: () => void;
}

interface ElectronWebFrameMain {
  url: string;
  parent: ElectronWebFrameMain | null;
}

interface ElectronIpcMainEvent {
  returnValue: unknown;
  senderFrame?: ElectronWebFrameMain | null;
  sender: ElectronWebContents;
}

interface ElectronIpcMainInvokeEvent {
  senderFrame?: ElectronWebFrameMain | null;
  sender: ElectronWebContents;
}

interface ElectronDisplay {
  workArea: DisplayWorkArea;
}

interface ElectronHeadersReceivedDetails {
  responseHeaders?: Record<string, string[]>;
}

interface ElectronSession {
  webRequest: {
    onHeadersReceived: (
      listener: (
        details: ElectronHeadersReceivedDetails,
        callback: (response: { responseHeaders?: Record<string, string[]> }) => void,
      ) => void,
    ) => void;
  };
  setPermissionRequestHandler: (
    handler: (
      webContents: unknown,
      permission: string,
      callback: (permissionGranted: boolean) => void,
    ) => void,
  ) => void;
}

interface ElectronWebContents {
  setWindowOpenHandler: (
    handler: (details: { url: string }) => { action: 'allow' | 'deny' },
  ) => void;
  on: (event: 'will-navigate', listener: (event: ElectronEvent, url: string) => void) => void;
  send: (channel: string, ...args: unknown[]) => void;
}

interface ElectronBrowserWindow {
  webContents: ElectronWebContents;
  isDestroyed: () => boolean;
  isMinimized: () => boolean;
  isFocused: () => boolean;
  isVisible: () => boolean;
  restore: () => void;
  show: () => void;
  focus: () => void;
  hide: () => void;
  destroy: () => void;
  getBounds: () => WindowBounds;
  loadURL: (url: string) => Promise<void>;
  on: (event: 'close', listener: (event: ElectronEvent) => void) => void;
}

interface ElectronBrowserWindowOptions extends WindowBounds {
  show?: boolean;
  minWidth: number;
  minHeight: number;
  title: string;
  webPreferences: {
    preload: string;
    contextIsolation: boolean;
    nodeIntegration: boolean;
    sandbox: boolean;
  };
}

interface ElectronMenuTemplateItem {
  role?: string;
  label?: string;
  type?: string;
  enabled?: boolean;
  click?: () => void;
  submenu?: ElectronMenuTemplateItem[];
}

interface ElectronMenuInstance {
  readonly __brand?: 'ElectronMenu';
}

interface ElectronNativeImage {
  readonly __brand?: 'ElectronNativeImage';
  isEmpty?: () => boolean;
  setTemplateImage?: (option: boolean) => void;
}

interface ElectronTray {
  setTitle: (title: string) => void;
  setToolTip: (toolTip: string) => void;
  setContextMenu: (menu: ElectronMenuInstance) => void;
  on: (event: 'click', listener: () => void) => void;
}

interface ElectronApp {
  isPackaged: boolean;
  requestSingleInstanceLock: () => boolean;
  exit: (exitCode?: number) => void;
  quit: () => void;
  whenReady: () => Promise<void>;
  on: (event: 'second-instance' | 'activate' | 'did-become-active' | 'window-all-closed' | 'before-quit', listener: () => void) => void;
}

interface ElectronIpcMain {
  on: (channel: string, listener: (event: ElectronIpcMainEvent, payload?: unknown) => void) => void;
  handle: (channel: string, listener: (event: ElectronIpcMainInvokeEvent, ...args: unknown[]) => unknown) => void;
}

interface ElectronModule {
  app: ElectronApp;
  BrowserWindow: new (options: ElectronBrowserWindowOptions) => ElectronBrowserWindow;
  dialog: { showErrorBox: (title: string, content: string) => void };
  globalShortcut: {
    register: (accelerator: string, callback: () => void) => boolean;
    unregisterAll: () => void;
  };
  ipcMain: ElectronIpcMain;
  Menu: {
    setApplicationMenu: (menu: ElectronMenuInstance | null) => void;
    buildFromTemplate: (template: ElectronMenuTemplateItem[]) => ElectronMenuInstance;
  };
  nativeImage: {
    createEmpty: () => ElectronNativeImage;
    createFromPath?: (imagePath: string) => ElectronNativeImage;
  };
  Notification: {
    new (options: { title: string; body: string }): NativeApprovalNotification;
    isSupported: () => boolean;
  };
  powerMonitor: {
    on: (event: 'resume', listener: () => void) => void;
  };
  screen: {
    getAllDisplays: () => ElectronDisplay[];
  };
  session: {
    defaultSession: ElectronSession;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
  };
  Tray: new (icon: ElectronNativeImage) => ElectronTray;
}

interface NotifyPayload {
  title?: string;
  body?: string;
}

const require = createRequire(import.meta.url);
const electron = require('electron') as ElectronModule;
const {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
  Tray,
} = electron;

const __dirname = dirname(fileURLToPath(import.meta.url));
const requestedHome = process.env.PEGAS_HOME?.trim() || join(homedir(), '.pegas');
const HOME_DIR = resolve(requestedHome.startsWith('~/') ? join(homedir(), requestedHome.slice(2)) : requestedHome);
const IDLE_DESTROY_MS = 60_000;
const ALLOWED_PERMISSIONS = new Set(['notifications', 'clipboard-read', 'clipboard-sanitized-write']);

let mainWindow: ElectronBrowserWindow | null = null;
let tray: ElectronTray | null = null;
let idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
let serverChild: ChildProcess | null = null;
let isQuitting = false;

function tryParseOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

function resolveServerEntry(): string {
  const resourcesPath = (process as ElectronProcess).resourcesPath;
  return app.isPackaged && resourcesPath
    ? join(resourcesPath, 'server', 'dist', 'index.mjs')
    : join(__dirname, '..', '..', 'server', 'dist', 'index.js');
}

function bootstrap(): void {
  // P0: Crash & runtime log to ~/.pegas/logs/desktop.log
  process.on('uncaughtException', (err) => appendDesktopLog('ERROR', `uncaughtException: ${err.stack ?? err.message}`, HOME_DIR));
  process.on('unhandledRejection', (reason) => appendDesktopLog('ERROR', `unhandledRejection: ${String(reason)}`, HOME_DIR));

  // P0: Single Instance Lock — exit immediately without initializing resources in second instance
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.exit(0);
    return;
  }

  // P0: macOS Login Shell PATH inheritance
  process.env.PATH = inheritLoginShellPath();
  const localToken = process.env.PEGAS_API_TOKEN || randomBytes(24).toString('hex');
  process.env.PEGAS_API_TOKEN = localToken;
  const endpoint = resolveDesktopEndpoint(process.env);
  const { capability: desktopControlKey, browserLogin } = createDesktopControl(endpoint.mode);
  const bundledCuaApp = process.platform === 'darwin' && app.isPackaged
    ? join(dirname(process.execPath), '..', 'Helpers', CUA_DRIVER_APP) : undefined;
  const setupDoctor = process.platform === 'darwin' && endpoint.mode === 'local'
    ? createSetupDoctor(bundledCuaApp, undefined, Boolean(bundledCuaApp)) : undefined;
  const devWebUrl = app.isPackaged ? undefined : process.env.PEGAS_DESKTOP_DEV_URL;
  const resourcesPath = (process as ElectronProcess).resourcesPath;
  const builtWebDir = app.isPackaged && resourcesPath
    ? join(resourcesPath, 'web', 'dist')
    : join(__dirname, '..', '..', 'web', 'dist');
  const assetsDir = app.isPackaged && resourcesPath
    ? join(resourcesPath, 'assets')
    : join(__dirname, '..', 'assets');
  const appIconPath = join(assetsDir, 'app-icon-512.png');
  const trayIconPath = join(assetsDir, process.platform === 'darwin' ? 'trayIconTemplate.png' : 'app-icon-256.png');

  let rendererUrl: string | undefined;
  let rendererServer: Server | undefined;
  let approvalNotifications: ReturnType<typeof startDesktopApprovalNotifications> | undefined;
  let trayActivity: ReturnType<typeof startTrayActivity> | undefined;
  const startup = new AbortController();
  const failedApprovalLoads = new WeakMap<ElectronBrowserWindow, symbol>();
  const allowedOrigins = new Set<string>();
  const apiOrigin = tryParseOrigin(endpoint.apiBaseUrl);
  let devOrigin = tryParseOrigin(devWebUrl);

  function isTrustedMainFrame(event: ElectronIpcMainInvokeEvent): boolean {
    const frame = event.senderFrame;
    return event.sender === mainWindow?.webContents && frame?.parent === null && isAllowedNavigationUrl(frame.url, allowedOrigins);
  }

  async function startLocalServer(): Promise<string | undefined> {
    if (endpoint.mode === 'remote') return;
    const serverEntry = resolveServerEntry();
    if (!existsSync(serverEntry)) {
      throw new Error(`缺少本地服务文件 ${serverEntry}。请重新安装 Pegas。`);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', PEGAS_HOST: '127.0.0.1', PEGAS_API_TOKEN: localToken };
    env.PEGAS_DESKTOP_BROWSER_SETUP = desktopControlKey;
    delete env.PEGAS_DESKTOP_CUA_APP;
    if (bundledCuaApp) env.PEGAS_DESKTOP_CUA_APP = bundledCuaApp;
    configureLocalPiEnvironment(env, { packaged: app.isPackaged, resourcesPath });
    serverChild = spawn(process.execPath, [serverEntry], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    serverChild.on('error', (err) => appendDesktopLog('ERROR', `Server startup failed: ${err.message}`, HOME_DIR));
    serverChild.stdout?.on('data', (d: Buffer) => appendDesktopLog('INFO', d.toString('utf-8').trim(), HOME_DIR));
    serverChild.stderr?.on('data', (d: Buffer) => appendDesktopLog('ERROR', d.toString('utf-8').trim(), HOME_DIR));
    return waitForLocalBackend(serverChild, startup.signal);
  }

  function stopLocalServer(): void {
    if (serverChild && !serverChild.killed && serverChild.exitCode === null && serverChild.signalCode === null) {
      serverChild.kill('SIGTERM');
    }
  }

  function configureSessionSecurity(): void {
    const connectSources = ["'self'"];
    if (apiOrigin) connectSources.push(apiOrigin);
    if (devOrigin) {
      connectSources.push(devOrigin, devOrigin.replace(/^http/, 'ws'));
    }
    const cspPolicy = [
      "default-src 'self'",
      devOrigin ? `script-src 'self' 'unsafe-inline' ${devOrigin}` : "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      `connect-src ${connectSources.join(' ')}`,
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join('; ');

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      const responseHeaders: Record<string, string[]> = {};
      for (const [headerName, headerValue] of Object.entries(details.responseHeaders ?? {})) {
        if (headerName.toLowerCase() === 'content-security-policy') continue;
        responseHeaders[headerName] = headerValue;
      }
      responseHeaders['Content-Security-Policy'] = [cspPolicy];
      callback({ responseHeaders });
    });

    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(ALLOWED_PERMISSIONS.has(permission));
    });
  }

  function openApprovalTask(window: ElectronBrowserWindow, target: string): void {
    failedApprovalLoads.delete(window);
    void openApprovalWindow(window, target, () => !isQuitting).catch((error: unknown) => {
      appendDesktopLog('ERROR', String(error), HOME_DIR);
      if (mainWindow !== window || window.isDestroyed() || isApprovalNavigationPending(window)) return;
      if (!window.isVisible() && !window.isMinimized()) {
        mainWindow = null;
        window.destroy();
        return;
      }
      const failure = Symbol();
      failedApprovalLoads.set(window, failure);
      if (!rendererUrl || target === rendererUrl) return;
      void window.loadURL(rendererUrl).then(() => {
        if (failedApprovalLoads.get(window) === failure) failedApprovalLoads.delete(window);
      }).catch((recoveryError: unknown) => appendDesktopLog('ERROR', String(recoveryError), HOME_DIR));
    });
  }

  function showOrCreateWindow(taskId?: string, approvalId?: string): void {
    if (isQuitting || !rendererUrl) return;
    const targetUrl = taskId ? approvalTaskUrl(rendererUrl, taskId, approvalId) : rendererUrl;
    if (!isAllowedNavigationUrl(targetUrl, allowedOrigins)) return;
    if (idleDestroyTimer) {
      clearTimeout(idleDestroyTimer);
      idleDestroyTimer = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (taskId) {
        openApprovalTask(mainWindow, targetUrl);
      } else if (!isApprovalNavigationPending(mainWindow)) {
        if (failedApprovalLoads.has(mainWindow)) {
          openApprovalTask(mainWindow, targetUrl);
        } else {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      }
      return;
    }
    const displays = screen.getAllDisplays().map((d: ElectronDisplay) => d.workArea);
    const bounds = validateWindowBounds(loadWindowBounds(HOME_DIR), displays);

    mainWindow = new BrowserWindow({
      ...bounds,
      minWidth: 900,
      minHeight: 620,
      title: 'Pegas',
      ...(existsSync(appIconPath) ? { icon: appIconPath } : {}),
      show: !taskId,
      webPreferences: {
        preload: join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    // P0: Open external links in OS default browser
    mainWindow.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });

    // Keep the preload attached to the application's own renderer.
    mainWindow.webContents.on('will-navigate', (event: ElectronEvent, url: string) => {
      if (!isAllowedNavigationUrl(url, allowedOrigins)) {
        event.preventDefault();
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      }
    });

    const window = mainWindow;
    if (taskId) openApprovalTask(window, targetUrl);
    else void window.loadURL(targetUrl).catch((error: unknown) => appendDesktopLog('ERROR', String(error), HOME_DIR));

    window.on('close', (e: ElectronEvent) => {
      if (!window.isDestroyed()) {
        saveWindowBounds(window.getBounds(), HOME_DIR);
      }
      if (!isQuitting) {
        e.preventDefault();
        cancelApprovalNavigation(window);
        window.hide();
        // P1 Lightweight Mode (magpie-inspired): destroy renderer after 60s idle to free Chromium memory
        if (idleDestroyTimer) clearTimeout(idleDestroyTimer);
        idleDestroyTimer = setTimeout(() => {
          idleDestroyTimer = null;
          if (mainWindow === window && !window.isDestroyed() && !window.isVisible()) {
            mainWindow = null;
            window.destroy();
            appendDesktopLog('INFO', 'Lightweight mode: destroyed idle BrowserWindow to reclaim memory.', HOME_DIR);
          }
        }, IDLE_DESTROY_MS);
      }
    });
  }

  function setupMenuAndTray(bridgeAddress: string | undefined): void {
    const browserItems: ElectronMenuTemplateItem[] = [];
    const emergencyItems: ElectronMenuTemplateItem[] = [];
    if (browserLogin && desktopControlKey && bridgeAddress) {
      const perform = (action: 'open' | 'finish') => {
        tray?.setToolTip(action === 'open' ? 'Pegas 正在准备登录浏览器' : 'Pegas 正在关闭登录浏览器');
        void sendBrowserSetup(bridgeAddress, desktopControlKey, action).catch((error: unknown) => {
          if (!isQuitting) dialog.showErrorBox('Pegas 浏览器', error instanceof Error ? error.message : '浏览器暂时不可用。');
        }).finally(() => tray?.setToolTip('Pegas — Personal AI Agent'));
      };
      browserItems.push(
        { label: '打开 Pegas 浏览器手动登录', click: () => perform('open') },
        { label: '完成浏览器登录并关闭', click: () => perform('finish') },
      );
    }
    if (desktopControlKey && bridgeAddress) {
      const report = (text: string) => {
        if (Notification.isSupported()) new Notification({ title: 'Pegas 急停', body: text }).show();
        tray?.setToolTip(text);
      };
      const emergency = async (action: 'stop' | 'resume') => {
        try {
          let state = await sendEmergencyControl(bridgeAddress, desktopControlKey, action);
          report(state.message);
          if (action !== 'stop' || state.phase !== 'stopping') return;
          for (let i = 0; i < 20 && state.phase === 'stopping' && !isQuitting; i++) {
            await delay(250);
            state = await sendEmergencyControl(bridgeAddress, desktopControlKey, 'status');
          }
          if (!isQuitting && state.phase !== 'stopping') report(state.message);
        } catch (error) {
          if (!isQuitting) report(error instanceof Error ? error.message : '无法确认 Pegas 的急停状态。');
        }
      };
      const stop = () => { void emergency('stop'); };
      emergencyItems.push({ label: '全局急停', click: stop },
        { label: '恢复队列', click: () => { void emergency('resume'); } });
      if (!globalShortcut.register('CommandOrControl+Shift+.', stop)) {
        appendDesktopLog('ERROR', '无法注册全局急停快捷键。可从 Pegas 菜单全局急停。', HOME_DIR);
      }
    }
    // P0: macOS default Edit menu so Cmd+C / Cmd+V / Cmd+A work natively
    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'appMenu' },
        { role: 'editMenu' },
        { role: 'viewMenu' },
        { role: 'windowMenu' },
        ...(browserItems.length ? [{ label: '浏览器', submenu: browserItems }] : []),
        ...(emergencyItems.length ? [{ label: '执行', submenu: emergencyItems }] : []),
      ]));
    }
    const loadedTrayIcon = existsSync(trayIconPath) && nativeImage.createFromPath
      ? nativeImage.createFromPath(trayIconPath)
      : null;
    const icon = loadedTrayIcon && !loadedTrayIcon.isEmpty?.() ? loadedTrayIcon : nativeImage.createEmpty();
    if (process.platform === 'darwin' && loadedTrayIcon && !loadedTrayIcon.isEmpty?.()) icon.setTemplateImage?.(true);
    const desktopTray = new Tray(icon);
    tray = desktopTray;
    desktopTray.setToolTip('Pegas — Personal AI Agent');
    const trayItems: ElectronMenuTemplateItem[] = [
      { label: '打开 Pegas', click: () => showOrCreateWindow() },
      ...browserItems,
      ...emergencyItems,
      { type: 'separator' },
      { label: '退出 Pegas', click: () => { isQuitting = true; app.quit(); } },
    ];
    const renderActivity = (activity: DesktopActivity | null) => {
      const { title, status } = formatTrayActivity(activity, endpoint.mode === 'remote');
      desktopTray.setTitle(title);
      desktopTray.setContextMenu(Menu.buildFromTemplate([
        { label: status, enabled: false }, { type: 'separator' }, ...trayItems,
      ]));
    };
    renderActivity(null);
    trayActivity = startTrayActivity(endpoint, renderActivity);
    desktopTray.on('click', () => showOrCreateWindow());
    globalShortcut.register('CommandOrControl+Shift+P', () => showOrCreateWindow());
  }

  app.on('second-instance', () => showOrCreateWindow());

  const rendererConfig = () => ({
    apiBaseUrl: endpoint.apiBaseUrl, apiToken: endpoint.apiToken, platform: process.platform,
    nativeApprovalNotifications: Boolean(approvalNotifications),
    setupDoctor: Boolean(setupDoctor),
  });
  ipcMain.handle('pegas:get-config', (event: ElectronIpcMainInvokeEvent) => {
    const senderUrl = event.senderFrame?.url;
    if (!isTrustedMainFrame(event)) {
      appendDesktopLog('ERROR', `Blocked pegas:get-config from untrusted frame: ${senderUrl ?? '<empty>'}`, HOME_DIR);
      throw new Error('Rejected pegas:get-config from untrusted sender frame');
    }
    return rendererConfig();
  });

  ipcMain.on('pegas:get-config-sync', (event: ElectronIpcMainEvent) => {
    const senderUrl = event.senderFrame?.url;
    if (!isTrustedMainFrame(event)) {
      appendDesktopLog('ERROR', `Blocked pegas:get-config-sync from untrusted frame: ${senderUrl ?? '<empty>'}`, HOME_DIR);
      event.returnValue = {
        apiBaseUrl: '',
        apiToken: '',
        platform: process.platform,
      };
      return;
    }
    event.returnValue = rendererConfig();
  });

  ipcMain.handle('pegas:setup-status', (event: ElectronIpcMainInvokeEvent) => {
    if (!setupDoctor || !isTrustedMainFrame(event)) throw new Error('Setup Doctor is unavailable.');
    return setupDoctor.status();
  });

  ipcMain.handle('pegas:setup-grant', (event: ElectronIpcMainInvokeEvent) => {
    if (!setupDoctor || !isTrustedMainFrame(event) || !mainWindow?.isFocused()) {
      throw new Error('Open the local desktop settings to start permission guidance.');
    }
    return setupDoctor.grant();
  });

  ipcMain.on('pegas:notify', (event: ElectronIpcMainEvent, rawPayload: unknown) => {
    if (!isTrustedMainFrame(event)) return;
    const payload = (rawPayload && typeof rawPayload === 'object' ? rawPayload : {}) as NotifyPayload;
    if (Notification.isSupported()) {
      new Notification({ title: payload.title ?? 'Pegas', body: payload.body ?? '' }).show();
    }
  });

  void app.whenReady().then(async () => {
    if (isQuitting) return;
    appendDesktopLog('INFO', `Pegas Desktop starting (mode=${endpoint.mode}, url=${endpoint.apiBaseUrl})`, HOME_DIR);
    const bridgeAddress = await startLocalServer();
    if (isQuitting) return;
    if (devWebUrl) {
      rendererUrl = devWebUrl;
    } else if (app.isPackaged || existsSync(join(builtWebDir, 'index.html'))) {
      const preferredPort = loadRendererPort(HOME_DIR);
      const renderer = await startRendererServer(builtWebDir, preferredPort);
      if (isQuitting) {
        renderer.server.close();
        return;
      }
      rendererServer = renderer.server;
      if (!preferredPort) saveRendererPort(HOME_DIR, Number(new URL(renderer.url).port));
      rendererUrl = renderer.url;
    } else {
      rendererUrl = 'http://127.0.0.1:4311';
      devOrigin = rendererUrl;
    }
    allowedOrigins.add(new URL(rendererUrl).origin);
    configureSessionSecurity();
    if (Notification.isSupported()) {
      const notifyApproval = createApprovalNotifier(
        (options) => new Notification(options),
        showOrCreateWindow,
        () => appendDesktopLog('ERROR', 'Native approval notification could not be displayed.', HOME_DIR),
      );
      approvalNotifications = startDesktopApprovalNotifications(endpoint, notifyApproval);
    }
    setupMenuAndTray(bridgeAddress);
    showOrCreateWindow();
    powerMonitor.on('resume', () => {
      trayActivity?.refresh();
      approvalNotifications?.retryFailed();
      approvalNotifications?.reconnect();
      appendDesktopLog('INFO', 'System resumed from sleep; notifying renderer to refresh SSE.', HOME_DIR);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('pegas:power-resume');
    });
  }).catch((err: unknown) => {
    if (isQuitting) return;
    rendererUrl = undefined;
    stopLocalServer();
    const message = err instanceof Error ? err.message : String(err);
    let detail: string;
    try {
      const logPath = appendDesktopLog('ERROR', `Desktop startup failed: ${message}`, HOME_DIR);
      detail = `日志：${logPath}`;
    } catch (logError) {
      console.error('Desktop startup failed and the log could not be written:', message, logError);
      detail = '无法写入本地日志，请检查数据目录权限。';
    }
    dialog.showErrorBox('Pegas 无法启动', `${message}\n\n${detail}`);
    app.quit();
  });

  app.on('activate', () => showOrCreateWindow());
  if (process.platform === 'darwin') app.on('did-become-active', () => approvalNotifications?.retryFailed());
  app.on('window-all-closed', () => { /* Keep the tray and approval subscription available. */ });
  app.on('before-quit', () => {
    isQuitting = true;
    startup.abort();
    trayActivity?.stop();
    approvalNotifications?.stop();
    setupDoctor?.close();
    globalShortcut.unregisterAll();
    rendererServer?.close();
    stopLocalServer();
  });
}

bootstrap();
