export interface ScheduleItem {
  id: string;
  projectId?: string | null;
  kind?: string;
  title?: string;
  prompt?: string;
  cronOrRunAt?: string;
  nextRunAt?: string | null;
  enabled?: boolean;
  dispatchMode?: 'off' | 'auto' | string;
  until?: string | null;
  timezone?: string;
  consecutiveFailures?: number;
}

type Fetcher = <T>(path: string, init?: RequestInit) => Promise<T>;

export function createScheduleApi(apiFetch: Fetcher) {
  return {
    listSchedules: () => apiFetch<{ schedules: ScheduleItem[] }>('/v1/schedules'),
    updateScheduleMode: (id: string, dispatchMode: 'off' | 'auto') =>
      apiFetch<{ ok: boolean; dispatchMode: string }>(`/v1/schedules/${encodeURIComponent(id)}/mode`, {
        method: 'PUT',
        body: JSON.stringify({ dispatchMode }),
      }),
    scheduleFollowUp: (input: { prompt: string; delaySeconds: number; taskId?: string | null; priority?: 'urgent' | 'normal' | 'digest' | 'silent' }) =>
      apiFetch<{ followUp: ScheduleItem }>('/v1/followups', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    createSchedule: (input: { title: string; prompt?: string; cron?: string; runAt?: string; until?: string; projectId?: string | null; timezone?: string }) =>
      apiFetch<{ schedule: ScheduleItem }>('/v1/schedules', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    updateSchedule: (id: string, patch: { title?: string; prompt?: string; cron?: string; runAt?: string; until?: string | null; timezone?: string; enabled?: boolean }) =>
      apiFetch<{ schedule: ScheduleItem }>(`/v1/schedules/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    deleteSchedule: (id: string) =>
      apiFetch<{ ok: boolean }>(`/v1/schedules/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    runScheduleNow: (id: string) =>
      apiFetch<{ ok: boolean; schedule: ScheduleItem | null }>(`/v1/schedules/${encodeURIComponent(id)}/run-now`, {
        method: 'POST',
        body: '{}',
      }),
  };
}
