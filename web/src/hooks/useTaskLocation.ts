import { useCallback, useEffect, useState } from 'react';
import type { CoreView } from '../components/studio/StudioLeftRail.js';

type TaskLocation = {
  taskId: string | null;
  deliveryId?: string;
  approvalId?: string;
  view: CoreView;
  previous?: 'task' | 'view' | 'delivery';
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
  const { searchParams } = new URL(browser.location.href);
  const taskId = searchParams.get('task') || null;
  const deliveryId = taskId ? searchParams.get('delivery') || undefined : undefined;
  const approvalId = taskId && !deliveryId ? searchParams.get('approval') || undefined : undefined;
  const entry = browser.history.state?.pegasTaskLocation;
  return {
    taskId,
    deliveryId,
    approvalId,
    view: readView(entry?.view),
    previous: taskId && entry?.taskId === taskId && entry.deliveryId === deliveryId && entry.approvalId === approvalId
      && (entry.previous === 'task' || entry.previous === 'view' || entry.previous === 'delivery')
      ? entry.previous : undefined,
  };
}

function setTaskParams(params: URLSearchParams, taskId: string | null, deliveryId?: string) {
  params.delete('approval');
  if (taskId) params.set('task', taskId);
  else params.delete('task');
  if (taskId && deliveryId) params.set('delivery', deliveryId);
  else params.delete('delivery');
}

export function taskDeliveryHref(taskId: string, deliveryId: string, search = '', hash = '') {
  const params = new URLSearchParams(search);
  setTaskParams(params, taskId, deliveryId);
  return `?${params}${hash}`;
}

export function writeTaskLocation(
  browser: LocationHistory,
  taskId: string | null,
  view?: CoreView,
  { replace = false, deliveryId }: { replace?: boolean; deliveryId?: string } = {},
) {
  const current = readTaskLocation(browser);
  const nextView = view ?? current.view;
  if (taskId === current.taskId && nextView === current.view && deliveryId === current.deliveryId && !current.approvalId) return current;

  const url = new URL(browser.location.href);
  setTaskParams(url.searchParams, taskId, deliveryId);
  const next = {
    taskId,
    deliveryId: taskId ? deliveryId : undefined,
    view: nextView,
    previous: !taskId ? undefined
      : replace ? current.previous
      : current.taskId === taskId ? 'delivery'
      : current.taskId ? 'task' : 'view',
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

  const openDelivery = useCallback((taskId: string, deliveryId: string) => {
    setLocation(writeTaskLocation(window, taskId, undefined, { deliveryId }));
  }, []);

  const closeDelivery = useCallback(() => {
    const { taskId } = readTaskLocation(window);
    setLocation(writeTaskLocation(window, taskId, undefined, { replace: true }));
  }, []);

  const close = useCallback(() => {
    if (readTaskLocation(window).previous) window.history.back();
    else setLocation(writeTaskLocation(window, null, undefined, { replace: true }));
  }, []);

  return { location, navigate, openDelivery, closeDelivery, close };
}
