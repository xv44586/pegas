import { useEffect, useRef } from 'react';
import { SseMessageSchema, type SseMessage } from '@pegas/contracts';
import { inferToolCategory, type ActivityEntry } from '../components/studio/run-activity-grouping.js';
import type { ToolCallItem } from '../components/tool-trace/RunToolTrace.js';
import { getApiBaseUrl, getApiToken, getDesktopBridge, pegasApi } from './client.js';
import { liveTaskStore } from './live-task-store.js';
import { createSseNotificationTracker } from './notifications.js';

export interface SseRefreshHandlers {
  onTasksUpdated: () => void;
  onTimelineUpdated: () => void;
  onApprovalsUpdated: () => void;
  onFullRefresh: () => void;
}

export function usePegasSse(handlers: SseRefreshHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    let active = true;
    let attempt = 0;
    let controller: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let tasksTimer: ReturnType<typeof setTimeout> | null = null;
    let timelineTimer: ReturnType<typeof setTimeout> | null = null;
    let approvalsTimer: ReturnType<typeof setTimeout> | null = null;
    const notifier = createSseNotificationTracker();

    const hydrateLiveness = () => {
      pegasApi
        .getOpsLiveness()
        .then((res) => {
          if (!active) return;
          const snapshots = res.snapshots ?? [];
          notifier.seedLiveness(snapshots);
          liveTaskStore.seedLiveness(snapshots);
        })
        .catch(() => undefined);
    };

    const scheduleTasks = () => {
      if (tasksTimer) return;
      tasksTimer = setTimeout(() => {
        tasksTimer = null;
        if (active) handlersRef.current.onTasksUpdated();
      }, 180);
    };

    const scheduleTimeline = () => {
      if (timelineTimer) return;
      timelineTimer = setTimeout(() => {
        timelineTimer = null;
        if (active) handlersRef.current.onTimelineUpdated();
      }, 180);
    };

    const scheduleApprovals = () => {
      if (approvalsTimer) return;
      approvalsTimer = setTimeout(() => {
        approvalsTimer = null;
        if (active) handlersRef.current.onApprovalsUpdated();
      }, 180);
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
      const myController = new AbortController();
      controller = myController;
      const isCurrent = () => active && !myController.signal.aborted && controller === myController;
      const token = getApiToken();
      try {
        const res = await fetch(`${getApiBaseUrl()}/v1/sse`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
          signal: myController.signal,
        });
        if (!res.ok || !res.body) {
          if (isCurrent()) {
            liveTaskStore.setConnected(false);
            scheduleReconnect();
          }
          return;
        }
        if (!isCurrent()) return;
        const wasReconnect = attempt > 0;
        attempt = 0;
        liveTaskStore.setConnected(true);
        if (wasReconnect) {
          liveTaskStore.resetTransientDeltas();
          handlersRef.current.onFullRefresh();
        }
        hydrateLiveness();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';

        while (isCurrent()) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
            if (!dataLine) continue;
            try {
              const raw: unknown = JSON.parse(dataLine.slice(5).trim());
              const parsed = SseMessageSchema.safeParse(raw);
              if (!parsed.success) continue;
              handleMessage(parsed.data);
            } catch {
              // Ignore malformed SSE frame payloads.
            }
          }
        }
        if (isCurrent()) {
          liveTaskStore.setConnected(false);
          scheduleReconnect();
        }
      } catch {
        if (isCurrent()) {
          liveTaskStore.setConnected(false);
          scheduleReconnect();
        }
      }
    }

    function handleMessage(msg: SseMessage) {
      notifier.handleMessage(msg);
      if (msg.type === 'run_liveness') {
        liveTaskStore.setLiveness(msg.snapshot);
        return;
      }
      if (msg.type === 'task_updated') {
        scheduleTasks();
        scheduleTimeline();
        scheduleApprovals();
        return;
      }
      if (msg.type === 'timeline_updated') {
        if (msg.taskId) liveTaskStore.bumpEventSeq(msg.taskId);
        scheduleTimeline();
        scheduleApprovals();
        return;
      }
      if (msg.type === 'approval_requested') {
        scheduleApprovals();
        scheduleTasks();
        return;
      }
      if (msg.type === 'run_delta' && msg.taskId) {
        liveTaskStore.appendDelta(msg.taskId, msg.text);
        return;
      }
      if (msg.type === 'run_progress_note' && msg.taskId) {
        liveTaskStore.addActivityEntry(msg.taskId, {
          kind: 'note',
          id: msg.noteId,
          runId: msg.runId,
          text: msg.text,
          createdAt: msg.createdAt,
        });
        return;
      }
      if (msg.type === 'run_tool' && msg.taskId) {
        const tid = msg.taskId;
        const id = `${msg.runId}:${msg.callId}`;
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
          liveTaskStore.addActivityEntry(tid, entry);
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
          liveTaskStore.upsertTool(tid, item);
        } else {
          const existingAct = liveTaskStore.getExistingActivityTool(tid, id);
          const existingTool = liveTaskStore.getExistingTool(tid, id);
          const failed = (msg.exitCode ?? 0) !== 0;
          const updatedAct: ActivityEntry = {
            kind: 'tool',
            id,
            runId: msg.runId,
            toolName: existingAct?.toolName ?? msg.toolName,
            category: existingAct?.category ?? msg.category ?? inferToolCategory(msg.toolName),
            argsPreview: existingAct?.argsPreview ?? msg.preview,
            outputPreview: msg.preview || undefined,
            resultSummary: msg.resultSummary,
            status: failed ? 'error' : 'done',
            exitCode: msg.exitCode ?? 0,
          };
          liveTaskStore.addActivityEntry(tid, updatedAct);
          const updatedTool: ToolCallItem = {
            id,
            runId: msg.runId,
            name: existingTool?.name ?? msg.toolName,
            args: existingTool?.args ?? msg.preview,
            status: failed ? 'failed' : 'done',
            duration: failed ? '失败' : '完成',
            exitCode: msg.exitCode ?? 0,
            resultSummary: msg.resultSummary,
            structured: msg.structured,
            output: msg.preview,
          };
          liveTaskStore.upsertTool(tid, updatedTool);
        }
      }
    }

    void connect();
    getDesktopBridge()?.onSystemResume?.(() => {
      if (!active) return;
      controller?.abort();
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      attempt = 0;
      liveTaskStore.resetTransientDeltas();
      void connect();
      handlersRef.current.onFullRefresh();
    });
    return () => {
      active = false;
      controller?.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (tasksTimer) clearTimeout(tasksTimer);
      if (timelineTimer) clearTimeout(timelineTimer);
      if (approvalsTimer) clearTimeout(approvalsTimer);
    };
  }, []);
}
