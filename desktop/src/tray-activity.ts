import { setTimeout as delay } from 'node:timers/promises';
import type { DesktopActivity } from '@pegas/contracts';

interface ActivityEndpoint {
  apiBaseUrl: string;
  apiToken: string;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

async function readActivity(endpoint: ActivityEndpoint, signal: AbortSignal): Promise<DesktopActivity | null> {
  try {
    const response = await fetch(`${endpoint.apiBaseUrl}/v1/ops/desktop-activity`, {
      headers: { authorization: `Bearer ${endpoint.apiToken}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const data = await response.json() as Partial<DesktopActivity> | null;
    if (!isCount(data?.runningTasks) || !isCount(data.pendingApprovals) || typeof data.cuaOccupied !== 'boolean') return null;
    return { runningTasks: data.runningTasks, pendingApprovals: data.pendingApprovals, cuaOccupied: data.cuaOccupied };
  } catch {
    return null;
  }
}

export function startTrayActivity(endpoint: ActivityEndpoint, update: (activity: DesktopActivity | null) => void) {
  const shutdown = new AbortController();
  let refresh = new AbortController();
  let previous: DesktopActivity | null = null;

  const watch = async () => {
    while (!shutdown.signal.aborted) {
      refresh = new AbortController();
      const signal = AbortSignal.any([shutdown.signal, refresh.signal]);
      const activity = await readActivity(endpoint, signal);
      if (signal.aborted) continue;
      if (activity?.runningTasks !== previous?.runningTasks || activity?.pendingApprovals !== previous?.pendingApprovals
        || activity?.cuaOccupied !== previous?.cuaOccupied) {
        previous = activity;
        update(activity);
      }
      try {
        await delay(activity ? 2_000 : 10_000, undefined, { signal, ref: false });
      } catch {
        // Wake or quit interrupts the time before the next status read.
      }
    }
  };
  void watch();
  return { refresh: () => refresh.abort(), stop: () => shutdown.abort() };
}

export function formatTrayActivity(activity: DesktopActivity | null, remote: boolean) {
  if (!activity) return { title: 'Pegas · 状态未知', status: remote ? '远端状态暂不可用' : '状态暂不可用' };
  const { runningTasks, pendingApprovals, cuaOccupied } = activity;
  const control = remote ? '远端桌面操控中' : '桌面操控中';
  const running = `${runningTasks} 运行中`;
  const pending = `${pendingApprovals} 待审批`;
  const priority = cuaOccupied ? control : pendingApprovals ? pending : runningTasks ? running : null;
  const title = priority ? `Pegas · ${priority}` : 'Pegas';
  const status = `${remote ? '远端 · ' : ''}${running} · ${pending} · ${cuaOccupied ? '桌面操控中' : '桌面操控空闲'}`;
  return { title, status };
}
