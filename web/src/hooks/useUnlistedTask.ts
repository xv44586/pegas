import { useCallback, useEffect, useRef, useState } from 'react';
import type { Task } from '@pegas/contracts';
import { ApiError, pegasApi, type TaskDetailPayload } from '../api/client.js';

type Resolution =
  | { taskId: string; detail: TaskDetailPayload }
  | { taskId: string; error: 'missing' | 'unavailable' };

export function useUnlistedTask(taskId: string | null, tasks: Task[], taskVersion: number) {
  const [resolution, setResolution] = useState<Resolution | null>(null);
  const [attempt, setAttempt] = useState(0);
  const lastListedTask = useRef<Task | undefined>(undefined);
  const listedTask = tasks.find((task) => task.id === taskId);
  const hasListedTask = Boolean(listedTask);

  useEffect(() => {
    if (listedTask) lastListedTask.current = listedTask;
    else if (lastListedTask.current?.id !== taskId) lastListedTask.current = undefined;
  }, [taskId, listedTask]);

  useEffect(() => {
    if (!taskId || hasListedTask) {
      setResolution(null);
      return;
    }

    const controller = new AbortController();
    void pegasApi.getTaskDetail(taskId, controller.signal)
      .then((detail) => {
        if (controller.signal.aborted) return;
        if (detail.task.id !== taskId) {
          setResolution({ taskId, error: 'unavailable' });
          return;
        }
        setResolution({ taskId, detail });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) {
          setResolution({ taskId, error: 'missing' });
        } else {
          setResolution((previous) => previous?.taskId === taskId && 'detail' in previous
            ? previous
            : { taskId, error: 'unavailable' });
        }
      });
    return () => controller.abort();
  }, [taskId, hasListedTask, taskVersion, attempt]);

  const patchArchive = useCallback((task: Task) => {
    if (lastListedTask.current?.id === task.id) {
      lastListedTask.current = { ...lastListedTask.current, uiArchivedAt: task.uiArchivedAt };
    }
    setResolution((previous) => previous?.taskId === task.id && 'detail' in previous
      ? { ...previous, detail: { ...previous.detail, task: { ...previous.detail.task, uiArchivedAt: task.uiArchivedAt } } }
      : previous);
  }, []);

  const retry = () => {
    setResolution(null);
    setAttempt((previous) => previous + 1);
  };
  const current = resolution?.taskId === taskId ? resolution : null;
  const detail = current && 'detail' in current ? current.detail : undefined;
  const error = current && 'error' in current ? current.error : null;
  const retainedTask = !error && lastListedTask.current?.id === taskId ? lastListedTask.current : undefined;
  return {
    task: listedTask ?? detail?.task ?? retainedTask,
    listedTask,
    detail,
    error,
    patchArchive,
    retry,
  };
}
