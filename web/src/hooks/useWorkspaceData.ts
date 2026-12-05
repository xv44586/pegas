import { useCallback, useEffect, useRef, useState } from 'react';
import type { OutboxMessageRecord, Project, Task, TimelineEvent } from '@pegas/contracts';
import { pegasApi, type ApprovalPolicy, type ExecutorHealthItem, type PendingApprovalItem } from '../api/client.js';
import { liveTaskStore } from '../api/live-task-store.js';
import { usePegasSse } from '../api/useSse.js';

const TERMINAL_TASK_STATUSES = new Set<Task['status']>(['completed', 'failed', 'cancelled']);

export function mergeTimelineEvents(existing: TimelineEvent[], incoming: TimelineEvent[]): TimelineEvent[] {
  const byId = new Map<string, TimelineEvent>();
  for (const ev of existing) byId.set(ev.id, ev);
  for (const ev of incoming) byId.set(ev.id, ev);
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return Array.from(byId.values()).sort(
    (a, b) => cmp(a.createdAt, b.createdAt) || cmp(a.id, b.id),
  );
}

export function applyTaskArchivePatch(tasks: Task[], task: Task): Task[] {
  const idx = tasks.findIndex((t) => t.id === task.id);
  if (idx < 0) return [task, ...tasks];
  const next = tasks.slice();
  next[idx] = { ...next[idx]!, uiArchivedAt: task.uiArchivedAt };
  return next;
}

function isAfterCursor(a: { at: string; id: string }, b: { at: string; id: string }): boolean {
  return a.at > b.at || (a.at === b.at && a.id > b.id);
}

export interface TimelinePageResult {
  events: TimelineEvent[];
  hasMore?: boolean;
  oldestAt?: string | null;
  oldestId?: string | null;
}

/**
 * Fetches the latest timeline page and pages backward until reaching `prevNewest`.
 * If `prevNewest` is still older than the fetched window after `maxExtraPages`,
 * `didReachPrevNewest` is `false` so the caller replaces the stale window rather
 * than merging two disconnected windows with a silent gap in between.
 */
export async function fetchTimelineWithBackfill(
  fetchPage: (opts: { limit: number; before?: string; beforeId?: string }) => Promise<TimelinePageResult>,
  prevNewest: { at: string; id: string } | null,
  maxExtraPages = 10,
): Promise<{
  events: TimelineEvent[];
  hasMore: boolean;
  oldestAt: string | null;
  oldestId: string | null;
  didReachPrevNewest: boolean;
}> {
  const first = await fetchPage({ limit: 80 });
  let collected = first.events;
  let hasMore = Boolean(first.hasMore);
  let oldestAt = first.oldestAt ?? null;
  let oldestId = first.oldestId ?? null;

  let extra = 0;
  while (
    prevNewest
    && hasMore
    && oldestAt
    && oldestId
    && extra < maxExtraPages
    && isAfterCursor({ at: oldestAt, id: oldestId }, prevNewest)
  ) {
    extra += 1;
    const page = await fetchPage({ limit: 80, before: oldestAt, beforeId: oldestId });
    if (page.events.length === 0) {
      hasMore = false;
      break;
    }
    collected = mergeTimelineEvents(page.events, collected);
    hasMore = Boolean(page.hasMore);
    oldestAt = page.oldestAt ?? oldestAt;
    oldestId = page.oldestId ?? oldestId;
  }

  const didReachPrevNewest = !prevNewest
    || !hasMore
    || !oldestAt
    || !oldestId
    || !isAfterCursor({ at: oldestAt, id: oldestId }, prevNewest);

  return { events: collected, hasMore, oldestAt, oldestId, didReachPrevNewest };
}

export function useWorkspaceData(focusedTaskId?: string | null) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [hasMoreTimeline, setHasMoreTimeline] = useState(false);
  const [oldestCursor, setOldestCursor] = useState<{ at: string; id: string } | null>(null);
  const [loadingOlderTimeline, setLoadingOlderTimeline] = useState(false);
  const [approvals, setApprovals] = useState<PendingApprovalItem[]>([]);
  const [outboxItems, setOutboxItems] = useState<OutboxMessageRecord[]>([]);
  const [deskCount, setDeskCount] = useState(0);
  const [yesterdaySpendUsd, setYesterdaySpendUsd] = useState<number | null>(null);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [routingV3, setRoutingV3] = useState<boolean>();
  const [settingsUnavailable, setSettingsUnavailable] = useState(false);
  const [defaultExecutor, setDefaultExecutor] = useState('builtin');
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>('ask');
  const [executors, setExecutors] = useState<ExecutorHealthItem[]>([]);
  const [focusedTaskVersion, setFocusedTaskVersion] = useState(0);

  const hasLoadedOlderRef = useRef(false);
  const newestKnownRef = useRef<{ at: string; id: string } | null>(null);
  const refreshSeqRef = useRef(0);
  const tasksSeqRef = useRef(0);
  const approvalsSeqRef = useRef(0);
  const inboxSeqRef = useRef(0);
  const settingsSeqRef = useRef(0);
  const updatingSettingsRef = useRef(false);
  const windowEpochRef = useRef(0);
  const loadingOlderRef = useRef(false);

  const refreshInbox = useCallback(() => {
    const seq = ++inboxSeqRef.current;
    pegasApi.getInbox().then((r) => {
      if (seq !== inboxSeqRef.current) return;
      setOutboxItems(r.items ?? []);
    }).catch(() => undefined);
  }, []);

  const refreshTasksOnly = useCallback(() => {
    const seq = ++tasksSeqRef.current;
    pegasApi.listTasks().then((r) => {
      if (seq !== tasksSeqRef.current) return;
      for (const t of r.tasks) {
        if (TERMINAL_TASK_STATUSES.has(t.status)) {
          liveTaskStore.evictTask(t.id);
        }
      }
      setTasks(r.tasks);
    }).catch(() => undefined);
  }, []);

  const patchTask = useCallback((task: Task) => {
    setTasks((prev) => applyTaskArchivePatch(prev, task));
  }, []);

  const refreshTimelineOnly = useCallback(() => {
    const seq = ++refreshSeqRef.current;
    const prevNewest = newestKnownRef.current;
    fetchTimelineWithBackfill((opts) => pegasApi.listTimeline(opts), prevNewest).then((r) => {
      if (seq !== refreshSeqRef.current) return;
      if (!r.didReachPrevNewest) {
        windowEpochRef.current += 1;
        hasLoadedOlderRef.current = false;
        setTimeline(r.events);
        const latest = r.events[r.events.length - 1];
        if (latest) newestKnownRef.current = { at: latest.createdAt, id: latest.id };
        setHasMoreTimeline(r.hasMore);
        if (r.oldestAt && r.oldestId) {
          setOldestCursor({ at: r.oldestAt, id: r.oldestId });
        }
        return;
      }
      setTimeline((prev) => {
        const merged = mergeTimelineEvents(prev, r.events);
        const latest = merged[merged.length - 1];
        if (latest) newestKnownRef.current = { at: latest.createdAt, id: latest.id };
        return merged;
      });
      if (!hasLoadedOlderRef.current) {
        setHasMoreTimeline(r.hasMore);
        if (r.oldestAt && r.oldestId) {
          setOldestCursor({ at: r.oldestAt, id: r.oldestId });
        }
      }
    }).catch(() => undefined);
  }, []);

  const loadOlderTimeline = useCallback(() => {
    if (!oldestCursor || loadingOlderRef.current) return;
    const epoch = windowEpochRef.current;
    loadingOlderRef.current = true;
    setLoadingOlderTimeline(true);
    pegasApi.listTimeline({ limit: 60, before: oldestCursor.at, beforeId: oldestCursor.id }).then((r) => {
      if (epoch !== windowEpochRef.current) return;
      hasLoadedOlderRef.current = true;
      setTimeline((prev) => mergeTimelineEvents(prev, r.events));
      setHasMoreTimeline(Boolean(r.hasMore));
      if (r.oldestAt && r.oldestId) {
        setOldestCursor({ at: r.oldestAt, id: r.oldestId });
      }
    }).catch((err) => {
      console.warn('[pegas] loadOlderTimeline failed:', err);
    }).finally(() => {
      loadingOlderRef.current = false;
      setLoadingOlderTimeline(false);
    });
  }, [oldestCursor]);

  const refreshApprovalsAndInbox = useCallback(() => {
    const seq = ++approvalsSeqRef.current;
    pegasApi.listApprovals().then((r) => {
      if (seq !== approvalsSeqRef.current) return;
      setApprovals(r.approvals);
    }).catch(() => undefined);
    refreshInbox();
  }, [refreshInbox]);

  const refresh = useCallback(() => {
    pegasApi.listProjects().then((r) => setProjects(r.projects)).catch(() => undefined);
    refreshTasksOnly();
    refreshTimelineOnly();
    refreshApprovalsAndInbox();
    pegasApi.listDesks().then((r) => setDeskCount(r.desks.length)).catch(() => undefined);
    pegasApi.getBriefing().then((r) => setYesterdaySpendUsd(r.briefing.yesterdaySpendUsd)).catch(() => undefined);
    const settingsSeq = ++settingsSeqRef.current;
    pegasApi.getSettings().then((r) => {
      if (settingsSeq !== settingsSeqRef.current || updatingSettingsRef.current) return;
      setSettingsUnavailable(false);
      setHasApiKey(r.settings.hasApiKey);
      setRoutingV3(r.routingV3 === true);
      setDefaultExecutor(r.settings.defaultExecutor);
      setApprovalPolicy(r.settings.approvalPolicy ?? 'ask');
      setExecutors(r.executors);
    }).catch(() => {
      if (settingsSeq === settingsSeqRef.current && !updatingSettingsRef.current) setSettingsUnavailable(true);
    });
  }, [refreshTasksOnly, refreshTimelineOnly, refreshApprovalsAndInbox]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  usePegasSse({
    onTasksUpdated: refreshTasksOnly,
    onTaskChanged: (taskId) => {
      if (taskId === focusedTaskId) setFocusedTaskVersion((version) => version + 1);
    },
    onTimelineUpdated: refreshTimelineOnly,
    onApprovalsUpdated: refreshApprovalsAndInbox,
    onFullRefresh: () => {
      if (focusedTaskId) setFocusedTaskVersion((version) => version + 1);
      refresh();
    },
  });

  const handleQuickSetting = async (patch: { defaultExecutor?: string; approvalPolicy?: ApprovalPolicy }) => {
    if (updatingSettingsRef.current) throw new Error('另一项设置正在保存。');
    updatingSettingsRef.current = true;
    settingsSeqRef.current++;
    try {
      const res = await pegasApi.updateSettings(patch);
      setDefaultExecutor(res.settings.defaultExecutor);
      setApprovalPolicy(res.settings.approvalPolicy ?? 'ask');
      if (patch.approvalPolicy && res.settings.approvalPolicy !== patch.approvalPolicy) throw new Error('权限档位未确认。');
    } finally {
      settingsSeqRef.current++;
      updatingSettingsRef.current = false;
    }
  };

  return {
    projects,
    tasks,
    focusedTaskVersion,
    patchTask,
    timeline,
    hasMoreTimeline,
    loadingOlderTimeline,
    loadOlderTimeline,
    approvals,
    outboxItems,
    deskCount,
    yesterdaySpendUsd,
    hasApiKey,
    routingV3,
    settingsUnavailable,
    defaultExecutor,
    approvalPolicy,
    executors,
    refresh,
    refreshInbox,
    handleQuickSetting,
  };
}
