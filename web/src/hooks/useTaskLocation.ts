import { useCallback, useEffect, useState } from 'react';
import type { CoreView } from '../components/studio/StudioLeftRail.js';

type TaskLocation = {
  taskId: string | null;
  view: CoreView;
  previous?: 'task' | 'view';
};

type LocationHistory = {
  location: Pick<Location, 'href'>;
  history: Pick<History, 'state' | 'pushState' | 'replaceState'>;
};

function readView(view: unknown): CoreView {
  switch (view) {
    case 'inbox':
    case 'tasks':
    case 'desk':
    case 'knowledge':
      return view;
    default:
      return 'chat';
  }
}

export function readTaskLocation(browser: LocationHistory): TaskLocation {
  const taskId = new URL(browser.location.href).searchParams.get('task') || null;
  const entry = browser.history.state?.pegasTaskLocation;
  return {
    taskId,
    view: readView(entry?.view),
    previous: taskId && entry?.taskId === taskId && (entry.previous === 'task' || entry.previous === 'view')
      ? entry.previous : undefined,
  };
}

export function writeTaskLocation(browser: LocationHistory, taskId: string | null, view?: CoreView, replace = false) {
  const current = readTaskLocation(browser);
  const nextView = view ?? current.view;
  if (taskId === current.taskId && nextView === current.view) return current;

  const url = new URL(browser.location.href);
  if (taskId) url.searchParams.set('task', taskId);
  else url.searchParams.delete('task');
  const next = {
    taskId,
    view: nextView,
    previous: taskId ? (current.taskId ? 'task' : 'view') : undefined,
  } satisfies TaskLocation;
  const state = { ...browser.history.state, pegasTaskLocation: next };
  if (!replace && (current.taskId || taskId)) browser.history.pushState(state, '', url);
  else browser.history.replaceState(state, '', url);
  return next;
}

export function useTaskLocation() {
  const [location, setLocation] = useState<TaskLocation>(() => (
    typeof window === 'undefined' ? { taskId: null, view: 'chat' } : readTaskLocation(window)
  ));
  useEffect(() => {
    const sync = () => setLocation(readTaskLocation(window));
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const navigate = useCallback((taskId: string | null, view?: CoreView) => {
    setLocation(writeTaskLocation(window, taskId, view));
  }, []);

  const close = useCallback(() => {
    if (readTaskLocation(window).previous) window.history.back();
    else setLocation(writeTaskLocation(window, null, undefined, true));
  }, []);

  return { location, navigate, close };
}
