import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Task } from '@pegas/contracts';
import { ApiError, pegasApi } from '../api/client.js';

const ARCHIVE_STORAGE_KEY = 'pegas:archived-tasks:v1';
const PENDING_MIGRATE_KEY = 'pegas:archived-tasks:pending-migrate:v1';
const V27_MIGRATED_KEY = 'pegas:archived-tasks:migrated-v27';
const SEEDED_MIGRATE_KEY = 'pegas:archived-tasks:seeded-migrate:v1';

function readIdSet(key: string, storage?: Pick<Storage, 'getItem'>): Set<string> {
  try {
    const raw = (storage ?? localStorage).getItem(key);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeIdSet(key: string, set: Set<string>, storage?: Pick<Storage, 'setItem'>): void {
  try {
    (storage ?? localStorage).setItem(key, JSON.stringify(Array.from(set)));
  } catch { /* Ignore storage quota failures. */ }
}

export function seedPendingMigrationIfNeeded(storage?: Pick<Storage, 'getItem' | 'setItem'>): Set<string> {
  try {
    const store = storage ?? localStorage;
    if (store.getItem(V27_MIGRATED_KEY) === '1') {
      writeIdSet(PENDING_MIGRATE_KEY, new Set(), store);
      return new Set();
    }
    if (store.getItem(SEEDED_MIGRATE_KEY) !== '1') {
      const pending = readIdSet(PENDING_MIGRATE_KEY, store);
      for (const id of readIdSet(ARCHIVE_STORAGE_KEY, store)) pending.add(id);
      writeIdSet(PENDING_MIGRATE_KEY, pending, store);
      store.setItem(SEEDED_MIGRATE_KEY, '1');
      return pending;
    }
  } catch { /* ignore */ }
  return readIdSet(PENDING_MIGRATE_KEY, storage);
}

function isNotFoundError(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 404;
  return err instanceof Error && /\b404\b/.test(err.message);
}

export function computeArchivedTaskIds(
  tasks: Task[],
  pendingMigrateIds: Set<string>,
  optimisticOverrides: Map<string, boolean>,
): Set<string> {
  const base = new Set<string>(pendingMigrateIds);
  for (const t of tasks) {
    if (t.uiArchivedAt) {
      base.add(t.id);
    }
  }
  for (const [id, archived] of optimisticOverrides.entries()) {
    if (archived) base.add(id);
    else base.delete(id);
  }
  return base;
}

export function useArchivedTasks(
  tasks: Task[] = [],
  onRefresh?: () => void,
  patchTask?: (task: Task) => void,
) {
  const [optimisticOverrides, setOptimisticOverrides] = useState<Map<string, boolean>>(() => new Map());
  const [pendingMigrateIds, setPendingMigrateIds] = useState<Set<string>>(() => seedPendingMigrationIfNeeded());
  const inFlightMigrateRef = useRef<Set<string>>(new Set());
  const opVersionRef = useRef<Map<string, number>>(new Map());

  // Clear optimistic overrides once server-backed `tasks` reflects the desired uiArchivedAt state
  useEffect(() => {
    if (optimisticOverrides.size === 0) return;
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const toClear: string[] = [];
    for (const [id, desired] of optimisticOverrides.entries()) {
      const t = taskById.get(id);
      if (t && Boolean(t.uiArchivedAt) === desired) {
        toClear.push(id);
      }
    }
    if (toClear.length > 0) {
      setOptimisticOverrides((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const id of toClear) {
          if (next.delete(id)) changed = true;
        }
        return changed ? next : prev;
      });
    }
  }, [tasks, optimisticOverrides]);

  // Per-item idempotent migration: remove an ID when its server call succeeds, is already synced, or returns 404
  useEffect(() => {
    if (pendingMigrateIds.size === 0 || tasks.length === 0) return;
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const alreadySynced: string[] = [];
    const toPush: string[] = [];

    for (const id of pendingMigrateIds) {
      const t = taskById.get(id);
      if (!t) continue; // Keep ID in pendingMigrateIds if outside the 50-task list
      if (t.uiArchivedAt) alreadySynced.push(id);
      else if (!inFlightMigrateRef.current.has(id)) toPush.push(id);
    }

    if (alreadySynced.length > 0) {
      setPendingMigrateIds((prev) => {
        const next = new Set(prev);
        for (const id of alreadySynced) next.delete(id);
        writeIdSet(PENDING_MIGRATE_KEY, next);
        return next;
      });
    }

    for (const id of toPush) {
      inFlightMigrateRef.current.add(id);
      const opVersion = opVersionRef.current.get(id);
      void pegasApi.setTaskArchived(id, true, true)
        .then((res) => {
          setPendingMigrateIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            writeIdSet(PENDING_MIGRATE_KEY, next);
            return next;
          });
          if (opVersionRef.current.get(id) !== opVersion) return;
          if (patchTask && res?.task) patchTask(res.task);
          else onRefresh?.();
        })
        .catch((err: unknown) => {
          if (isNotFoundError(err)) {
            setPendingMigrateIds((prev) => {
              if (!prev.has(id)) return prev;
              const next = new Set(prev);
              next.delete(id);
              writeIdSet(PENDING_MIGRATE_KEY, next);
              return next;
            });
          }
          /* Keep non-404 id in pendingMigrateIds so it retries on next refresh. */
        })
        .finally(() => {
          inFlightMigrateRef.current.delete(id);
        });
    }
  }, [tasks, pendingMigrateIds, onRefresh, patchTask]);

  const archivedTaskIds = useMemo(
    () => computeArchivedTaskIds(tasks, pendingMigrateIds, optimisticOverrides),
    [tasks, pendingMigrateIds, optimisticOverrides],
  );

  const setArchiveState = useCallback((taskId: string, nextArchived: boolean) => {
    const opVersion = (opVersionRef.current.get(taskId) ?? 0) + 1;
    opVersionRef.current.set(taskId, opVersion);

    setOptimisticOverrides((prev) => {
      const next = new Map(prev);
      next.set(taskId, nextArchived);
      return next;
    });
    if (!nextArchived) {
      setPendingMigrateIds((prev) => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        writeIdSet(PENDING_MIGRATE_KEY, next);
        return next;
      });
    }
    const stored = readIdSet(ARCHIVE_STORAGE_KEY);
    if (nextArchived) stored.add(taskId);
    else stored.delete(taskId);
    writeIdSet(ARCHIVE_STORAGE_KEY, stored);

    void pegasApi.setTaskArchived(taskId, nextArchived)
      .then((res) => {
        if (opVersionRef.current.get(taskId) !== opVersion) return;
        if (patchTask && res?.task) {
          patchTask(res.task);
          setOptimisticOverrides((prev) => {
            if (!prev.has(taskId)) return prev;
            const next = new Map(prev);
            next.delete(taskId);
            return next;
          });
        } else {
          onRefresh?.();
        }
      })
      .catch(() => { /* Keep optimistic local state if offline. */ });
  }, [onRefresh, patchTask]);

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
