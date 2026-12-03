import { useCallback, useEffect, useRef, useState } from 'react';
import type { OutboxMessageRecord, Project, Task, TimelineEvent } from '@pegas/contracts';
import { pegasApi, type ApprovalPolicy, type ExecutorHealthItem, type PendingApprovalItem } from '../api/client.js';
import { usePegasSse } from '../api/useSse.js';

export function mergeTimelineEvents(existing: TimelineEvent[], incoming: TimelineEvent[]): TimelineEvent[] {
  const byId = new Map<string, TimelineEvent>();
  for (const ev of existing) byId.set(ev.id, ev);
  for (const ev of incoming) byId.set(ev.id, ev);
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return Array.from(byId.values()).sort(
    (a, b) => cmp(a.createdAt, b.createdAt) || cmp(a.id, b.id),
  );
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

export function useWorkspaceData() {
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
  const [defaultExecutor, setDefaultExecutor] = useState('builtin');
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>('ask');
  const [executors, setExecutors] = useState<ExecutorHealthItem[]>([]);

  const hasLoadedOlderRef = useRef(false);
  const newestKnownRef = useRef<{ at: string; id: string } | null>(null);
  const refreshSeqRef = useRef(0);
  const loadingOlderRef = useRef(false);

  const refreshInbox = useCallback(() => {
    pegasApi.getInbox().then((r) => setOutboxItems(r.items ?? [])).catch(() => undefined);
  }, []);

  const refreshTasksOnly = useCallback(() => {
    pegasApi.listTasks().then((r) => setTasks(r.tasks)).catch(() => undefined);
  }, []);

  const refreshTimelineOnly = useCallback(() => {
    const seq = ++refreshSeqRef.current;
    const prevNewest = newestKnownRef.current;
    fetchTimelineWithBackfill((opts) => pegasApi.listTimeline(opts), prevNewest).then((r) => {
      if (seq !== refreshSeqRef.current) return;
      if (!r.didReachPrevNewest) {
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
    loadingOlderRef.current = true;
    setLoadingOlderTimeline(true);
    pegasApi.listTimeline({ limit: 60, before: oldestCursor.at, beforeId: oldestCursor.id }).then((r) => {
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
    pegasApi.listApprovals().then((r) => setApprovals(r.approvals)).catch(() => undefined);
    refreshInbox();
  }, [refreshInbox]);

  const refresh = useCallback(() => {
    pegasApi.listProjects().then((r) => setProjects(r.projects)).catch(() => undefined);
    refreshTasksOnly();
    refreshTimelineOnly();
    refreshApprovalsAndInbox();
    pegasApi.listDesks().then((r) => setDeskCount(r.desks.length)).catch(() => undefined);
    pegasApi.getBriefing().then((r) => setYesterdaySpendUsd(r.briefing.yesterdaySpendUsd)).catch(() => undefined);
    pegasApi.getSettings().then((r) => {
      setHasApiKey(r.settings.hasApiKey);
      setDefaultExecutor(r.settings.defaultExecutor);
      setApprovalPolicy(r.settings.approvalPolicy ?? 'ask');
      setExecutors(r.executors);
    }).catch(() => undefined);
  }, [refreshTasksOnly, refreshTimelineOnly, refreshApprovalsAndInbox]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  usePegasSse({
    onTasksUpdated: refreshTasksOnly,
    onTimelineUpdated: refreshTimelineOnly,
    onApprovalsUpdated: refreshApprovalsAndInbox,
    onFullRefresh: refresh,
  });

  const handleQuickSetting = async (patch: { defaultExecutor?: string; approvalPolicy?: ApprovalPolicy }) => {
    const res = await pegasApi.updateSettings(patch);
    setDefaultExecutor(res.settings.defaultExecutor);
    setApprovalPolicy(res.settings.approvalPolicy ?? 'ask');
  };

  return {
    projects,
    tasks,
    timeline,
    hasMoreTimeline,
    loadingOlderTimeline,
    loadOlderTimeline,
    approvals,
    outboxItems,
    deskCount,
    yesterdaySpendUsd,
    hasApiKey,
    defaultExecutor,
    approvalPolicy,
    executors,
    refresh,
    refreshInbox,
    handleQuickSetting,
  };
}
