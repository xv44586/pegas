import { useCallback, useMemo, useState } from 'react';
import type { Task } from '@pegas/contracts';
import { pegasApi } from '../api/client.js';

const ARCHIVE_STORAGE_KEY = 'pegas:archived-tasks:v1';

function readLocalFallback(): Set<string> {
  try {
    const raw = localStorage.getItem(ARCHIVE_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export function useArchivedTasks(tasks: Task[] = [], onRefresh?: () => void) {
  const [optimisticOverrides, setOptimisticOverrides] = useState<Map<string, boolean>>(() => new Map());

  const archivedTaskIds = useMemo(() => {
    const base = readLocalFallback();
    for (const t of tasks) {
      if (t.uiArchivedAt) base.add(t.id);
      else base.delete(t.id);
    }
    for (const [id, archived] of optimisticOverrides.entries()) {
      if (archived) base.add(id);
      else base.delete(id);
    }
    return base;
  }, [tasks, optimisticOverrides]);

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
