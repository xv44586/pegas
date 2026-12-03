import { useCallback, useState } from 'react';

const ARCHIVE_STORAGE_KEY = 'pegas:archived-tasks:v1';

function persistArchived(next: Set<string>): void {
  try {
    localStorage.setItem(ARCHIVE_STORAGE_KEY, JSON.stringify(Array.from(next)));
  } catch { /* Ignore storage quota failures. */ }
}

export function useArchivedTasks() {
  const [archivedTaskIds, setArchivedTaskIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(ARCHIVE_STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      return new Set();
    }
  });

  const toggleArchiveTask = useCallback((taskId: string) => {
    setArchivedTaskIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      persistArchived(next);
      return next;
    });
  }, []);

  const unarchiveTask = useCallback((taskId: string) => {
    setArchivedTaskIds((prev) => {
      if (!prev.has(taskId)) return prev;
      const next = new Set(prev);
      next.delete(taskId);
      persistArchived(next);
      return next;
    });
  }, []);

  return { archivedTaskIds, toggleArchiveTask, unarchiveTask };
}
