import { useEffect, useRef, useState } from 'react';
import { SseMessageSchema, type SseMessage, type TaskLivenessSnapshot } from '@pegas/contracts';
import { inferToolCategory, type ActivityEntry } from '../components/studio/run-activity-grouping.js';
import type { ToolCallItem } from '../components/tool-trace/RunToolTrace.js';
import { getApiBaseUrl, getApiToken, getDesktopBridge, pegasApi } from './client.js';
import { createSseNotificationTracker } from './notifications.js';

export interface LiveRunState {
  connected: boolean;
  toolsByTask: Record<string, ToolCallItem[]>;
  activityByTask: Record<string, ActivityEntry[]>;
  deltasByTask: Record<string, string>;
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  lastEventAt: string | null;
}

export function usePegasSse(onTaskUpdated?: () => void): LiveRunState {
  const [connected, setConnected] = useState(false);
  const [toolsByTask, setToolsByTask] = useState<Record<string, ToolCallItem[]>>({});
  const [activityByTask, setActivityByTask] = useState<Record<string, ActivityEntry[]>>({});
  const [deltasByTask, setDeltasByTask] = useState<Record<string, string>>({});
  const [livenessByTask, setLivenessByTask] = useState<Record<string, TaskLivenessSnapshot>>({});
  const [lastEventAt, setLastEventAt] = useState<string | null>(null);
  const onTaskUpdatedRef = useRef(onTaskUpdated);
  onTaskUpdatedRef.current = onTaskUpdated;

  useEffect(() => {
    let active = true;
    let attempt = 0;
    let controller: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const notifier = createSseNotificationTracker();

    const hydrateLiveness = () => {
      pegasApi
        .getOpsLiveness()
        .then((res) => {
          if (!active) return;
          const snapshots = res.snapshots ?? [];
          notifier.seedLiveness(snapshots);
          const next: Record<string, TaskLivenessSnapshot> = {};
          for (const snap of snapshots) {
            next[snap.taskId] = snap;
          }
          setLivenessByTask((prev) => ({ ...prev, ...next }));
        })
        .catch(() => undefined);
    };

    const scheduleRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (active) onTaskUpdatedRef.current?.();
      }, 200);
    };

    const scheduleReconnect = () => {
      if (!active) return;
      const delayMs = Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4));
      attempt += 1;
      reconnectTimer = setTimeout(() => {
        if (active) void connect();
      }, delayMs);
    };

    async function connect() {
      controller = new AbortController();
      const token = getApiToken();
      try {
        const res = await fetch(`${getApiBaseUrl()}/v1/sse`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          if (active) {
            setConnected(false);
            scheduleReconnect();
          }
          return;
        }
        attempt = 0;
        setConnected(true);
        hydrateLiveness();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';

        while (active) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
            if (!dataLine) continue;
            try {
              const raw = JSON.parse(dataLine.slice(5).trim());
              const parsed = SseMessageSchema.safeParse(raw);
              if (!parsed.success) continue;
              handleMessage(parsed.data);
            } catch {
              // Ignore malformed SSE frame payloads.
            }
          }
        }
        if (active) {
          setConnected(false);
          scheduleReconnect();
        }
      } catch {
        if (active) {
          setConnected(false);
          scheduleReconnect();
        }
      }
    }

    function handleMessage(msg: SseMessage) {
      setLastEventAt(new Date().toLocaleTimeString());
      notifier.handleMessage(msg);
      if (msg.type === 'run_liveness') {
        setLivenessByTask((prev) => ({ ...prev, [msg.snapshot.taskId]: msg.snapshot }));
        return;
      }
      if (msg.type === 'task_updated' || msg.type === 'timeline_updated' || msg.type === 'approval_requested') {
        scheduleRefresh();
        return;
      }
      if (msg.type === 'run_delta' && msg.taskId) {
        const tid = msg.taskId;
        setDeltasByTask((prev) => ({ ...prev, [tid]: (prev[tid] ?? '') + msg.text }));
        return;
      }
      if (msg.type === 'run_progress_note' && msg.taskId) {
        const tid = msg.taskId;
        setActivityByTask((prev) => {
          const list = [...(prev[tid] ?? [])];
          if (!list.some((x) => x.id === msg.noteId)) {
            list.push({ kind: 'note', id: msg.noteId, runId: msg.runId, text: msg.text, createdAt: msg.createdAt });
          }
          return { ...prev, [tid]: list };
        });
        return;
      }
      if (msg.type === 'run_tool' && msg.taskId) {
        const tid = msg.taskId;
        const id = `${msg.runId}:${msg.callId}`;
        setActivityByTask((prev) => {
          const list = [...(prev[tid] ?? [])];
          const idx = list.findIndex((x) => x.id === id);
          if (msg.phase === 'start') {
            const entry: ActivityEntry = {
              kind: 'tool',
              id,
              runId: msg.runId,
              toolName: msg.toolName,
              category: msg.category ?? inferToolCategory(msg.toolName),
              argsPreview: msg.preview,
              status: 'running',
            };
            if (idx >= 0) list[idx] = entry;
            else list.push(entry);
          } else {
            const existing = idx >= 0 && list[idx]?.kind === 'tool' ? list[idx] : null;
            const failed = (msg.exitCode ?? 0) !== 0;
            const updated: ActivityEntry = {
              kind: 'tool',
              id,
              runId: msg.runId,
              toolName: existing?.toolName ?? msg.toolName,
              category: existing?.category ?? msg.category ?? inferToolCategory(msg.toolName),
              argsPreview: existing?.argsPreview ?? msg.preview,
              outputPreview: msg.preview || undefined,
              resultSummary: msg.resultSummary,
              status: failed ? 'error' : 'done',
              exitCode: msg.exitCode ?? 0,
            };
            if (idx >= 0) list[idx] = updated;
            else list.push(updated);
          }
          return { ...prev, [tid]: list };
        });
        setToolsByTask((prev) => {
          const list = [...(prev[tid] ?? [])];
          const idx = list.findIndex((x) => x.id === id);
          if (msg.phase === 'start') {
            const item: ToolCallItem = {
              id,
              runId: msg.runId,
              name: msg.toolName,
              args: msg.preview,
              status: 'running',
              duration: '进行中',
              progress: msg.progress,
              output: '',
            };
            if (idx >= 0) list[idx] = item;
            else list.push(item);
          } else {
            const existing = idx >= 0 ? list[idx] : null;
            const failed = (msg.exitCode ?? 0) !== 0;
            const updated: ToolCallItem = {
              id,
              runId: msg.runId,
              name: existing?.name ?? msg.toolName,
              args: existing?.args ?? msg.preview,
              status: failed ? 'failed' : 'done',
              duration: failed ? '失败' : '完成',
              exitCode: msg.exitCode ?? 0,
              resultSummary: msg.resultSummary,
              structured: msg.structured,
              output: msg.preview,
            };
            if (idx >= 0) list[idx] = updated;
            else list.push(updated);
          }
          return { ...prev, [tid]: list };
        });
      }
    }

    void connect();
    getDesktopBridge()?.onSystemResume?.(() => {
      if (!active) return;
      controller?.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      attempt = 0;
      void connect();
      scheduleRefresh();
    });
    return () => {
      active = false;
      controller?.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, []);

  return { connected, toolsByTask, activityByTask, deltasByTask, livenessByTask, lastEventAt };
}
