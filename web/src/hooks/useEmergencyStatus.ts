import { createContext, useCallback, useEffect, useRef, useState } from 'react';
import type { TaskUiContext } from '@pegas/contracts';
import { pegasApi, type EmergencyStatus } from '../api/client.js';

export const EmergencyContext = createContext<TaskUiContext['emergency']>(null);

export function useEmergencyStatus() {
  const [status, setStatus] = useState<EmergencyStatus | null>(null);
  const revision = useRef(0);
  const update = useCallback((next: EmergencyStatus) => {
    revision.current++;
    setStatus(next);
  }, []);
  useEffect(() => {
    const ctrl = new AbortController();
    let pending = false;
    const read = async () => {
      if (pending || document.hidden) return;
      pending = true;
      const before = revision.current;
      try {
        const next = await pegasApi.getEmergencyStatus(ctrl.signal);
        if (!ctrl.signal.aborted && revision.current === before) setStatus(next);
      } catch (err) {
        if (!ctrl.signal.aborted) console.warn('[pegas] getEmergencyStatus failed:', err);
      } finally { pending = false; }
    };
    void read();
    const timer = window.setInterval(read, 5000);
    document.addEventListener('visibilitychange', read);
    return () => { ctrl.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', read); };
  }, []);
  return { status, update };
}
