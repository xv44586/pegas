import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Task } from '@pegas/contracts';
import { pegasApi } from '../api/client.js';

const ARCHIVE_STORAGE_KEY = 'pegas:archived-tasks:v1';
const ARCHIVE_MIGRATED_KEY = 'pegas:archived-tasks:migrated-v27';

function readLocalFallback(): Set<string> {
  try {
    const raw = localStorage.getItem(ARCHIVE_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export function computeArchivedTaskIds(
  tasks: Task[],
  localIds: Set<string>,
  migrated: boolean,
  optimisticOverrides: Map<string, boolean>,
): Set<string> {
  const base = new Set(localIds);
  for (const t of tasks) {
    if (t.uiArchivedAt) {
      base.add(t.id);
    } else if (migrated) {
      base.delete(t.id);
    }
  }
  for (const [id, archived] of optimisticOverrides.entries()) {
    if (archived) base.add(id);
    else base.delete(id);
  }
  return base;
}

export function useArchivedTasks(tasks: Task[] = [], onRefresh?: () => void) {
  const [optimisticOverrides, setOptimisticOverrides] = useState<Map<string, boolean>>(() => new Map());
  const migrationStartedRef = useRef(false);
  const [migrated, setMigrated] = useState(() => {
    try {
      return localStorage.getItem(ARCHIVE_MIGRATED_KEY) === '1';
    } catch {
      return false;
    }
  });

  // One-time upgrade migration: push pre-v2.7 localStorage archived IDs to backend ui_archived_at
  useEffect(() => {
    if (migrated || migrationStartedRef.current || tasks.length === 0) return;
    migrationStartedRef.current = true;
    const localIds = readLocalFallback();
    const toMigrate = tasks.filter((t) => localIds.has(t.id) && !t.uiArchivedAt).map((t) => t.id);
    if (toMigrate.length === 0) {
      try { localStorage.setItem(ARCHIVE_MIGRATED_KEY, '1'); } catch { /* ignore */ }
      setMigrated(true);
      return;
    }
    void Promise.allSettled(toMigrate.map((id) => pegasApi.setTaskArchived(id, true))).then(() => {
      try { localStorage.setItem(ARCHIVE_MIGRATED_KEY, '1'); } catch { /* ignore */ }
      setMigrated(true);
      onRefresh?.();
    });
  }, [tasks, migrated, onRefresh]);

  const archivedTaskIds = useMemo(
    () => computeArchivedTaskIds(tasks, readLocalFallback(), migrated, optimisticOverrides),
    [tasks, migrated, optimisticOverrides],
  );

  const setArchiveState = useCallback((taskId: string, nextArchived: boolean) => {
    setOptimisticOverrides((prev) => {
      const next = new Map(prev);
      next.set(taskId, nextArchived);
      return next;
    });
    try {
      const stored = readLocalFallback();
      if (nextArchived) stored.add(taskId);
      else stored.delete(taskId);
      localStorage.setItem(ARCHIVE_STORAGE_KEY, JSON.stringify(Array.from(stored)));
    } catch { /* Ignore storage quota failures. */ }

    void pegasApi.setTaskArchived(taskId, nextArchived)
      .then(() => {
        setOptimisticOverrides((prev) => {
          if (!prev.has(taskId)) return prev;
          const next = new Map(prev);
          next.delete(taskId);
          return next;
        });
        onRefresh?.();
      })
      .catch(() => { /* Keep optimistic local state if offline. */ });
  }, [onRefresh]);

  const toggleArchiveTask = useCallback((taskId: string) => {
    setArchiveState(taskId, !archivedTaskIds.has(taskId));
  }, [archivedTaskIds, setArchiveState]);

  const unarchiveTask = useCallback((taskId: string) => {
    if (archivedTaskIds.has(taskId)) {
      setArchiveState(taskId, false);
    }
  }, [archivedTaskIds, setArchiveState]);

  return { archivedTaskIds, toggleArchiveTask, unarchiveTask };
}
