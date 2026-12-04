import { useEffect, useState } from 'react';
import { pegasApi, type EmergencyStatus } from '../../api/client.js';

export function ComposerEmergencyStatus() {
  const [status, setStatus] = useState<EmergencyStatus>();
  const [pending, setPending] = useState(false);
  const [stopUnconfirmed, setStopUnconfirmed] = useState(false);

  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const poll = async () => {
      try {
        const next = await pegasApi.getEmergencyStatus(AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]));
        if (!controller.signal.aborted) {
          setStatus(next);
          if (next.phase !== 'running') setStopUnconfirmed(false);
        }
      } catch { /* Keep the last confirmed state until the next successful read. */ }
      finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), 1000);
      }
    };
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [pending]);

  if (!status || (status.phase === 'running' && !status.cuaOccupied && !stopUnconfirmed)) return null;
  const stop = async () => {
    setPending(true);
    setStopUnconfirmed(false);
    try { setStatus(await pegasApi.emergencyStop()); }
    catch { setStopUnconfirmed(true); }
    finally { setPending(false); }
  };
  const paused = status.phase !== 'running';

  return <div className="inline-flex flex-wrap items-center gap-1.5 t-xs text-[var(--danger)]">
    <span role="status">{pending ? '正在请求急停…' : stopUnconfirmed ? '急停请求未确认' : paused ? status.message : '桌面操控中'}</span>
    {!paused && <button type="button" className="rounded-md border border-current px-2 py-0.5 font-semibold"
      disabled={pending} onClick={() => void stop()}>全局急停</button>}
  </div>;
}
