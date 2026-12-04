interface PegasDesktopConfig {
  apiBaseUrl: string;
  apiToken: string;
  platform?: string;
  nativeApprovalNotifications?: boolean;
  setupDoctor?: boolean;
}

interface ElectronPreloadModule {
  contextBridge: {
    exposeInMainWorld: (key: string, api: Record<string, unknown>) => void;
  };
  ipcRenderer: {
    send: (channel: string, payload?: unknown) => void;
    sendSync: (channel: string) => unknown;
    invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
    on: (channel: string, listener: (_event: unknown, ...args: unknown[]) => void) => void;
    removeListener: (channel: string, listener: (_event: unknown, ...args: unknown[]) => void) => void;
  };
}

// Sandboxed Electron preload executes as CommonJS with a restricted require('electron').
const { contextBridge, ipcRenderer } = require('electron') as ElectronPreloadModule;

const DEFAULT_CONFIG: PegasDesktopConfig = {
  apiBaseUrl: 'http://127.0.0.1:4310',
  apiToken: '',
};

function parseDesktopConfig(raw: unknown): PegasDesktopConfig {
  if (!raw || typeof raw !== 'object') return DEFAULT_CONFIG;
  const record = raw as Record<string, unknown>;
  return {
    apiBaseUrl: typeof record.apiBaseUrl === 'string' ? record.apiBaseUrl : DEFAULT_CONFIG.apiBaseUrl,
    apiToken: typeof record.apiToken === 'string' ? record.apiToken : DEFAULT_CONFIG.apiToken,
    nativeApprovalNotifications: record.nativeApprovalNotifications === true,
    setupDoctor: record.setupDoctor === true,
    ...(typeof record.platform === 'string' ? { platform: record.platform } : {}),
  };
}

function loadInitialConfigSync(): PegasDesktopConfig {
  try {
    return parseDesktopConfig(ipcRenderer.sendSync('pegas:get-config-sync'));
  } catch {
    return DEFAULT_CONFIG;
  }
}

async function getConfig(): Promise<PegasDesktopConfig> {
  const raw = await ipcRenderer.invoke('pegas:get-config');
  return parseDesktopConfig(raw);
}

const initialConfig = loadInitialConfigSync();

contextBridge.exposeInMainWorld('pegasDesktop', {
  isDesktop: true,
  nativeApprovalNotifications: initialConfig.nativeApprovalNotifications === true,
  platform: initialConfig.platform ?? process.platform,
  apiBaseUrl: initialConfig.apiBaseUrl,
  apiToken: initialConfig.apiToken,
  getConfig,
  ...(initialConfig.setupDoctor ? { setupDoctor: {
    status: () => ipcRenderer.invoke('pegas:setup-status'),
    grant: () => ipcRenderer.invoke('pegas:setup-grant'),
  } } : {}),
  notify: (title: string, body: string) => ipcRenderer.send('pegas:notify', { title, body }),
  onSystemResume: (cb: () => void): (() => void) => {
    const listener = () => {
      cb();
    };
    ipcRenderer.on('pegas:power-resume', listener);
    return () => {
      ipcRenderer.removeListener('pegas:power-resume', listener);
    };
  },
});
