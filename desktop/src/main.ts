import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendDesktopLog,
  inheritLoginShellPath,
  loadWindowBounds,
  resolveDesktopEndpoint,
  saveWindowBounds,
  validateWindowBounds,
} from './shell-helpers.js';

const require = createRequire(import.meta.url);
const electron = require('electron') as any;
const { app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, screen, shell, Tray } = electron;

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOME_DIR = process.env.PEGAS_HOME ?? join(homedir(), '.pegas');
const IDLE_DESTROY_MS = 60_000;

let mainWindow: any = null;
let tray: any = null;
let idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
let serverChild: ChildProcess | null = null;
let isQuitting = false;

// P0: Crash & runtime log to ~/.pegas/logs/desktop.log
process.on('uncaughtException', (err) => appendDesktopLog('ERROR', `uncaughtException: ${err.stack ?? err.message}`, HOME_DIR));
process.on('unhandledRejection', (reason) => appendDesktopLog('ERROR', `unhandledRejection: ${String(reason)}`, HOME_DIR));

// P0: Single Instance Lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showOrCreateWindow());
}

// P0: macOS Login Shell PATH inheritance
process.env.PATH = inheritLoginShellPath();
const localToken = process.env.PEGAS_API_TOKEN || randomBytes(24).toString('hex');
process.env.PEGAS_API_TOKEN = localToken;
const endpoint = resolveDesktopEndpoint(process.env);
process.env.PEGAS_DESKTOP_API_URL = endpoint.apiBaseUrl;
process.env.PEGAS_DESKTOP_API_TOKEN = endpoint.apiToken;

function startLocalServer(): void {
  if (endpoint.mode === 'remote') return;
  const serverEntry = join(__dirname, '..', '..', 'server', 'dist', 'index.js');
  if (!existsSync(serverEntry)) {
    appendDesktopLog('ERROR', `Server bundle missing at ${serverEntry}`, HOME_DIR);
    return;
  }
  serverChild = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PEGAS_HOST: '127.0.0.1', PEGAS_API_TOKEN: localToken },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverChild.stdout?.on('data', (d: Buffer) => appendDesktopLog('INFO', d.toString('utf-8').trim(), HOME_DIR));
  serverChild.stderr?.on('data', (d: Buffer) => appendDesktopLog('ERROR', d.toString('utf-8').trim(), HOME_DIR));
}

function showOrCreateWindow(): void {
  if (idleDestroyTimer) {
    clearTimeout(idleDestroyTimer);
    idleDestroyTimer = null;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  const displays = screen.getAllDisplays().map((d: any) => d.workArea);
  const bounds = validateWindowBounds(loadWindowBounds(HOME_DIR), displays);

  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 900,
    minHeight: 620,
    title: 'Pegas',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // P0: Open external links in OS default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  const devWebUrl = process.env.PEGAS_DESKTOP_DEV_URL;
  const builtIndex = join(__dirname, '..', '..', 'web', 'dist', 'index.html');
  if (devWebUrl) {
    void mainWindow.loadURL(devWebUrl);
  } else if (existsSync(builtIndex)) {
    void mainWindow.loadFile(builtIndex);
  } else {
    void mainWindow.loadURL('http://127.0.0.1:4311');
  }

  mainWindow.on('close', (e: any) => {
    saveWindowBounds(mainWindow.getBounds(), HOME_DIR);
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
      // P1 Lightweight Mode (magpie-inspired): destroy renderer after 60s idle to free Chromium memory
      idleDestroyTimer = setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
          mainWindow.destroy();
          mainWindow = null;
          appendDesktopLog('INFO', 'Lightweight mode: destroyed idle BrowserWindow to reclaim memory.', HOME_DIR);
        }
      }, IDLE_DESTROY_MS);
    }
  });
}

function setupMenuAndTray(): void {
  // P0: macOS default Edit menu so Cmd+C / Cmd+V / Cmd+A work natively
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ]));
  }
  const icon = nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setTitle('Pegas');
  tray.setToolTip('Pegas — Personal AI Agent');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 Pegas', click: () => showOrCreateWindow() },
    { type: 'separator' },
    { label: '退出 Pegas', click: () => { isQuitting = true; app.quit(); } },
  ]));
  tray.on('click', () => showOrCreateWindow());
  globalShortcut.register('CommandOrControl+Shift+P', () => showOrCreateWindow());
}

ipcMain.on('pegas:notify', (_ev: unknown, payload: { title?: string; body?: string }) => {
  if (Notification.isSupported()) {
    new Notification({ title: payload?.title ?? 'Pegas', body: payload?.body ?? '' }).show();
  }
});

app.whenReady().then(() => {
  appendDesktopLog('INFO', `Pegas Desktop starting (mode=${endpoint.mode}, url=${endpoint.apiBaseUrl})`, HOME_DIR);
  startLocalServer();
  setupMenuAndTray();
  showOrCreateWindow();
  powerMonitor.on('resume', () => {
    appendDesktopLog('INFO', 'System resumed from sleep; notifying renderer to refresh SSE.', HOME_DIR);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('pegas:power-resume');
  });
});

app.on('activate', () => showOrCreateWindow());
app.on('before-quit', () => {
  isQuitting = true;
  globalShortcut.unregisterAll();
  if (serverChild && !serverChild.killed) {
    serverChild.kill('SIGTERM');
  }
});
