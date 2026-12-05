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

export function approvalTaskUrl(rendererUrl: string, taskId: string, approvalId?: string) {
  const url = new URL(rendererUrl);
  url.searchParams.delete('delivery');
  url.searchParams.set('task', taskId);
  if (approvalId) url.searchParams.set('approval', approvalId);
  else url.searchParams.delete('approval');
  return url.href;
}

interface ApprovalWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  loadURL(url: string): Promise<void>;
}

const approvalLoads = new WeakMap<ApprovalWindow, symbol>();

export function isApprovalNavigationPending(window: ApprovalWindow) {
  return approvalLoads.has(window);
}

export function cancelApprovalNavigation(window: ApprovalWindow): void {
  approvalLoads.delete(window);
}

export async function openApprovalWindow(window: ApprovalWindow, target: string, canShow: () => boolean) {
  const load = Symbol();
  approvalLoads.set(window, load);
  try {
    await window.loadURL(target);
    if (approvalLoads.get(window) !== load || !canShow() || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  } catch (error) {
    if (approvalLoads.get(window) === load && canShow() && !window.isDestroyed()) throw error;
  } finally {
    if (approvalLoads.get(window) === load) approvalLoads.delete(window);
  }
}

export function createApprovalNotifier(
  create: (options: { title: string; body: string }) => NativeApprovalNotification,
  openTask: (taskId: string, approvalId: string) => void,
  onFailure: () => void,
) {
  const retained = new Set<NativeApprovalNotification>();
  return (approval: ApprovalNotice, deliveryFailed: () => void = () => undefined) => {
    let notice: NativeApprovalNotification | undefined;
    const failed = () => {
      if (notice && !retained.delete(notice)) return;
      onFailure();
      deliveryFailed();
    };
    try {
      const native = create({ title: 'Pegas 待你拍板', body: approval.summary.slice(0, 256) });
      notice = native;
      retained.add(native);
      if (retained.size > 100) {
        const oldest = retained.values().next().value;
        if (oldest) {
          retained.delete(oldest);
          oldest.close();
        }
      }
      native.on('click', () => {
        if (retained.delete(native)) openTask(approval.taskId, approval.id);
      });
      native.on('failed', failed);
      if (process.platform !== 'win32') native.on('close', () => { retained.delete(native); });
      native.show();
    } catch {
      failed();
    }
  };
}

function isApprovalNotice(value: unknown): value is ApprovalNotice {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 512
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

export function startDesktopApprovalNotifications(endpoint: Endpoint, notify: (approval: ApprovalNotice, failed: () => void) => void) {
  const application = new AbortController();
  let connection: AbortController | undefined;
  const attempts = new Map<string, { count: number; failed: boolean }>();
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
    for (const id of attempts.keys()) {
      if (!pendingIds.has(id)) attempts.delete(id);
    }
    for (const approval of approvals) {
      if (signal.aborted) return;
      const prior = attempts.get(approval.id);
      if (prior && (!prior.failed || prior.count >= 2)) continue;
      const attempt = { count: (prior?.count ?? 0) + 1, failed: false };
      attempts.set(approval.id, attempt);
      notify(approval, () => {
        if (application.signal.aborted || attempts.get(approval.id) !== attempt || attempt.failed) return;
        attempt.failed = true;
        if (attempt.count === 1) queueMicrotask(() => connection?.abort());
      });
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
  return {
    stop: () => application.abort(),
    reconnect: () => connection?.abort(),
    retryFailed: () => {
      let retry = false;
      for (const attempt of attempts.values()) {
        if (attempt.failed && attempt.count === 2) {
          // One new attempt after an OS lifecycle change. Preserve ordinary reconnect deduplication.
          attempt.count = 1;
          retry = true;
        }
      }
      if (retry) connection?.abort();
    },
  };
}
