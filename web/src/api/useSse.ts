import { useEffect, useRef } from 'react';
import { SseMessageSchema, type SseMessage } from '@pegas/contracts';
import { inferToolCategory, type ActivityEntry } from '../components/studio/run-activity-grouping.js';
import type { ToolCallItem } from '../components/tool-trace/RunToolTrace.js';
import { getApiBaseUrl, getApiToken, getDesktopBridge, pegasApi } from './client.js';
import { liveTaskStore } from './live-task-store.js';
import { liveLogStore } from './live-log-store.js';
import { createSseNotificationTracker } from './notifications.js';

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export interface SseRefreshHandlers {
  onTasksUpdated: () => void;
  onTaskChanged?: (taskId: string) => void;
  onTimelineUpdated: () => void;
  onApprovalsUpdated: () => void;
  onFullRefresh: () => void | Promise<unknown>;
}

export function usePegasSse(handlers: SseRefreshHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const lastSeenSeqRef = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    let attempt = 0;
    let pendingResumeRefresh = false;
    let controller: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let tasksTimer: ReturnType<typeof setTimeout> | null = null;
    let timelineTimer: ReturnType<typeof setTimeout> | null = null;
    let approvalsTimer: ReturnType<typeof setTimeout> | null = null;
    const notifier = createSseNotificationTracker();

    const runFullRefresh = (trackPending = false) => {
      try {
        const res = handlersRef.current.onFullRefresh();
        if (trackPending && res && typeof (res as Promise<unknown>).then === 'function') {
          void (res as Promise<unknown>).then(
            () => {
              pendingResumeRefresh = false;
            },
            () => {
              pendingResumeRefresh = true;
            },
          );
        } else if (trackPending) {
          pendingResumeRefresh = false;
        }
      } catch {
        if (trackPending) pendingResumeRefresh = true;
      }
    };

    const hydrateLiveness = () => {
      pegasApi
        .getOpsLiveness()
        .then((res) => {
          if (!active) return;
          const snapshots = res.snapshots ?? [];
          notifier.seedLiveness(snapshots);
          liveTaskStore.seedLiveness(snapshots);
          pegasApi.getOpsLogs(40).then((r) => {
            if (active && (r.logs?.length || r.bootId)) liveLogStore.hydrate(r.logs ?? [], r.bootId);
          }).catch(() => undefined);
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
        const needsRefresh = wasReconnect || pendingResumeRefresh;
        attempt = 0;
        liveTaskStore.setConnected(true);
        if (needsRefresh) {
          lastSeenSeqRef.current = null;
          liveTaskStore.clearRunLive();
          liveTaskStore.bumpAllEventSeqs();
          runFullRefresh(true);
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
      if (typeof msg.seq === 'number') {
        const prevSeq = lastSeenSeqRef.current;
        if (prevSeq !== null && msg.seq > prevSeq + 1) {
          runFullRefresh();
        }
        if (prevSeq === null || msg.seq > prevSeq) {
          lastSeenSeqRef.current = msg.seq;
        }
      }
      notifier.handleMessage(msg);
      if (msg.type === 'ops_log') {
        liveLogStore.push(msg.source, msg.summary, msg.taskId ?? undefined, msg.seq);
        return;
      }
      if (msg.type === 'task_updated') {
        liveLogStore.push('task', `${msg.taskId.slice(0, 8)} → ${msg.status}`, msg.taskId, msg.seq);
      } else if (msg.type === 'approval_requested') {
        liveLogStore.push('approval', msg.summary || '待审批', msg.taskId, msg.seq);
      } else if (msg.type === 'timeline_updated') {
        liveLogStore.push('timeline', msg.taskId ? `对话更新 (${msg.taskId.slice(0, 8)})` : '主对话更新', msg.taskId ?? undefined);
      } else if (msg.type === 'run_progress_note' && msg.taskId) {
        liveLogStore.push('note', msg.text.slice(0, 80), msg.taskId);
      } else if (msg.type === 'run_tool' && msg.taskId) {
        liveLogStore.push('tool', `${msg.toolName} (${msg.phase})`, msg.taskId, msg.seq);
      } else if (msg.type === 'run_liveness') {
        liveLogStore.push('liveness', `${msg.snapshot.taskId.slice(0, 8)} · ${msg.snapshot.health}`, msg.snapshot.taskId);
      }
      if (msg.type === 'run_liveness') {
        liveTaskStore.setLiveness(msg.snapshot);
        return;
      }
      if (msg.type === 'task_updated') {
        if (TERMINAL_TASK_STATUSES.has(msg.status)) {
          liveTaskStore.clearRunLive(msg.taskId);
        }
        handlersRef.current.onTaskChanged?.(msg.taskId);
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
      if (msg.type === 'inbox_updated') {
        scheduleApprovals();
        return;
      }
      if (msg.type === 'run_delta' && msg.taskId) {
        liveTaskStore.appendDelta(msg.taskId, msg.text, msg.runId);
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
    const unbindResume = getDesktopBridge()?.onSystemResume?.(() => {
      if (!active) return;
      controller?.abort();
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      pendingResumeRefresh = true;
      lastSeenSeqRef.current = null;
      liveTaskStore.clearRunLive();
      liveTaskStore.bumpAllEventSeqs();
      void connect();
      runFullRefresh(true);
    });
    return () => {
      active = false;
      if (typeof unbindResume === 'function') unbindResume();
      controller?.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (tasksTimer) clearTimeout(tasksTimer);
      if (timelineTimer) clearTimeout(timelineTimer);
      if (approvalsTimer) clearTimeout(approvalsTimer);
    };
  }, []);
}
