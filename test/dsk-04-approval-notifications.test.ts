import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  approvalTaskUrl, createApprovalNotifier, isApprovalNavigationPending, openApprovalWindow, startDesktopApprovalNotifications,
  type NativeApprovalNotification,
} from '../desktop/src/approval-notifications.js';

describe('desktop approval notifications', () => {
  it('reconciles active approvals after connecting and reconnecting without a renderer', async () => {
    const token = randomUUID();
    const origin = { id: 'approval-original', taskId: 'task-one', summary: '检查文件改动' };
    const later = { id: 'approval-later', taskId: 'task-two', summary: '查看新修改' };
    let approvals = [origin];
    const streams = new Set<ServerResponse>();
    let unauthenticated = 0;
    let connections = 0;
    let snapshots = 0;
    const server = createServer((request, response) => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        unauthenticated += 1;
        response.writeHead(401).end();
      } else if (request.url === '/v1/sse') {
        connections += 1;
        streams.add(response);
        response.on('close', () => { streams.delete(response); });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: {"type":"heartbeat"}\n\n');
      } else if (request.url === '/v1/approvals') {
        snapshots += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ approvals }));
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const notices: string[] = [];
    const subscription = startDesktopApprovalNotifications(
      { apiBaseUrl: `http://127.0.0.1:${port}`, apiToken: token },
      (approval) => { notices.push(approval.id); },
    );
    try {
      await vi.waitFor(() => expect(notices).toEqual([origin.id]));
      for (const stream of streams) {
        stream.write('data: {"type":"approval_');
        stream.write('requested"}\n\n');
      }
      await vi.waitFor(() => expect(snapshots).toBe(2));
      expect(notices).toEqual([origin.id]);
      approvals = [origin, later];
      // The server has no event replay. An approval appearing off-stream must be found by the reconnect query.
      for (const stream of streams) stream.end();
      await vi.waitFor(() => expect(notices).toEqual([origin.id, later.id]), { timeout: 4_000 });
      expect(connections).toBe(2);
      subscription.reconnect();
      await vi.waitFor(() => expect(connections).toBe(3), { timeout: 4_000 });
      await vi.waitFor(() => expect(snapshots).toBe(4));
      expect(notices).toEqual([origin.id, later.id]);
      expect(unauthenticated).toBe(0);
    } finally {
      subscription.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('shows a notification without opening a window and builds the target on the renderer origin', () => {
    const events = new Map<string, () => void>();
    const notice: NativeApprovalNotification = {
      on: (name, listener) => { events.set(name, listener); },
      close: vi.fn(),
      show: vi.fn(),
    };
    const open = vi.fn();
    const reportFailure = vi.fn();
    const notify = createApprovalNotifier(() => notice, open, reportFailure);
    const taskId = 'task-one?untrusted=https://other.example';
    notify({ id: 'approval', taskId, summary: '修改文档' });
    expect(notice.show).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    events.get('click')?.();
    expect(open).toHaveBeenCalledWith(taskId);
    const url = new URL(approvalTaskUrl('http://127.0.0.1:4321/?source=desktop&delivery=old', taskId));
    expect(url.origin).toBe('http://127.0.0.1:4321');
    expect(url.searchParams.get('task')).toBe(taskId);
    expect(url.searchParams.get('source')).toBe('desktop');
    expect(url.searchParams.has('delivery')).toBe(false);
    events.get('failed')?.();
    expect(reportFailure).toHaveBeenCalledOnce();
  });

  it('keeps the old window hidden until its task URL finishes loading', async () => {
    let finish!: () => void;
    const loading = new Promise<void>((resolve) => { finish = resolve; });
    const window = {
      isVisible: () => true,
      isDestroyed: () => false,
      isMinimized: () => true,
      hide: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      restore: vi.fn(),
      loadURL: vi.fn(() => loading),
    };
    const open = openApprovalWindow(window, 'http://127.0.0.1:4321/?task=task-one', () => true);
    expect(window.hide).toHaveBeenCalledOnce();
    expect(isApprovalNavigationPending(window)).toBe(true);
    expect(window.show).not.toHaveBeenCalled();
    expect(window.focus).not.toHaveBeenCalled();
    finish();
    await open;
    expect(isApprovalNavigationPending(window)).toBe(false);
    expect(window.restore).toHaveBeenCalledOnce();
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();
    window.show.mockClear();
    await openApprovalWindow(window, 'http://127.0.0.1:4321/?task=task-two', () => false);
    expect(window.show).not.toHaveBeenCalled();
    window.loadURL.mockRejectedValueOnce(new Error('Renderer unavailable'));
    await expect(openApprovalWindow(window, 'http://127.0.0.1:4321/?task=task-three', () => true)).rejects.toThrow('Renderer unavailable');
    expect(isApprovalNavigationPending(window)).toBe(false);
  });
});
