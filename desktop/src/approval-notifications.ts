import { setTimeout as delay } from 'node:timers/promises';

interface Endpoint {
  apiBaseUrl: string;
  apiToken: string;
}

interface ApprovalNotice {
  id: string;
  taskId: string;
  summary: string;
}

export interface NativeApprovalNotification {
  on(event: 'click' | 'failed' | 'close', callback: () => void): void;
  close(): void;
  show(): void;
}

export function approvalTaskUrl(rendererUrl: string, taskId: string) {
  const url = new URL(rendererUrl);
  url.searchParams.delete('delivery');
  url.searchParams.set('task', taskId);
  return url.href;
}

interface ApprovalWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  hide(): void;
  restore(): void;
  show(): void;
  focus(): void;
  loadURL(url: string): Promise<void>;
}

const approvalLoads = new WeakMap<ApprovalWindow, symbol>();

export function isApprovalNavigationPending(window: ApprovalWindow) {
  return approvalLoads.has(window);
}

export async function openApprovalWindow(window: ApprovalWindow, target: string, canShow: () => boolean) {
  const load = Symbol();
  approvalLoads.set(window, load);
  try {
    if (window.isVisible()) window.hide();
    await window.loadURL(target);
    if (approvalLoads.get(window) !== load || !canShow() || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  } finally {
    if (approvalLoads.get(window) === load) approvalLoads.delete(window);
  }
}

export function createApprovalNotifier(
  create: (options: { title: string; body: string }) => NativeApprovalNotification,
  openTask: (taskId: string) => void,
  onFailure: () => void,
) {
  const retained = new Set<NativeApprovalNotification>();
  return (approval: ApprovalNotice) => {
    const notice = create({ title: 'Pegas 待你拍板', body: approval.summary.slice(0, 256) });
    retained.add(notice);
    if (retained.size > 100) {
      const oldest = retained.values().next().value;
      if (oldest) {
        retained.delete(oldest);
        oldest.close();
      }
    }
    notice.on('click', () => {
      retained.delete(notice);
      openTask(approval.taskId);
    });
    notice.on('failed', () => {
      retained.delete(notice);
      onFailure();
    });
    if (process.platform !== 'win32') notice.on('close', () => { retained.delete(notice); });
    notice.show();
  };
}

function isApprovalNotice(value: unknown): value is ApprovalNotice {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === 'string' && item.id.length > 0
    && typeof item.taskId === 'string' && item.taskId.length > 0 && item.taskId.length <= 512
    && typeof item.summary === 'string';
}

function approvalSignal(line: string): boolean {
  if (!line.startsWith('data:')) return false;
  try {
    const event = JSON.parse(line.slice(5)) as { type?: unknown } | null;
    return event?.type === 'approval_requested';
  } catch {
    // A malformed SSE event does not affect the authoritative approval query.
    return false;
  }
}

export function startDesktopApprovalNotifications(endpoint: Endpoint, notify: (approval: ApprovalNotice) => void) {
  const application = new AbortController();
  let connection: AbortController | undefined;
  const notifiedIds = new Set<string>();
  const headers = { authorization: `Bearer ${endpoint.apiToken}` };
  const request = (path: string, requestSignal: AbortSignal) =>
    fetch(`${endpoint.apiBaseUrl}${path}`, { headers, signal: requestSignal, redirect: 'error' });

  const refresh = async (signal: AbortSignal) => {
    const response = await request('/v1/approvals', AbortSignal.any([signal, AbortSignal.timeout(6_000)]));
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Approval refresh failed');
    }
    const data = await response.json() as { approvals?: unknown } | null;
    if (!Array.isArray(data?.approvals)) throw new Error('Invalid approval snapshot');
    if (signal.aborted) return;
    const approvals = data.approvals.filter(isApprovalNotice);
    const pendingIds = new Set(approvals.map((item) => item.id));
    for (const id of notifiedIds) {
      if (!pendingIds.has(id)) notifiedIds.delete(id);
    }
    for (const approval of approvals) {
      if (notifiedIds.has(approval.id)) continue;
      notify(approval);
      notifiedIds.add(approval.id);
    }
  };

  const listen = async (signal: AbortSignal) => {
    const response = await request('/v1/sse', signal);
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('Approval stream unavailable');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let lineBuffer = '';
    try {
      // Subscribe before reading the snapshot so new requests cannot fall between the two.
      await refresh(signal);
      while (!signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) return;
        const lines = (lineBuffer + decoder.decode(chunk.value, { stream: true })).split('\n');
        lineBuffer = lines.pop() ?? '';
        if (lineBuffer.length > 1024 * 1024) throw new Error('Invalid approval stream');
        if (lines.some(approvalSignal)) await refresh(signal);
      }
    } finally {
      try { await reader.cancel(); } catch { /* Stream may already be closed or aborted. */ }
      reader.releaseLock();
    }
  };

  const run = async () => {
    const { signal } = application;
    while (!signal.aborted) {
      connection = new AbortController();
      try { await listen(AbortSignal.any([signal, connection.signal])); } catch { /* Reconcile on reconnect. */ }
      if (signal.aborted) return;
      try { await delay(1_000, undefined, { signal, ref: false }); } catch { return; }
    }
  };
  void run();
  return { stop: () => application.abort(), reconnect: () => connection?.abort() };
}
