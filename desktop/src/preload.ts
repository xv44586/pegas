import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { contextBridge, ipcRenderer } = require('electron') as {
  contextBridge: { exposeInMainWorld: (key: string, api: Record<string, unknown>) => void };
  ipcRenderer: { send: (ch: string, payload?: unknown) => void; on: (ch: string, fn: () => void) => void };
};

const apiBaseUrl = process.env.PEGAS_DESKTOP_API_URL ?? 'http://127.0.0.1:4310';
const apiToken = process.env.PEGAS_DESKTOP_API_TOKEN ?? '';

contextBridge.exposeInMainWorld('pegasDesktop', {
  isDesktop: true,
  platform: process.platform,
  apiBaseUrl,
  apiToken,
  notify: (title: string, body: string) => ipcRenderer.send('pegas:notify', { title, body }),
  onSystemResume: (cb: () => void) => ipcRenderer.on('pegas:power-resume', cb),
});
