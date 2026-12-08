import React, { useEffect, useState } from 'react';
import { pegasApi, type ScheduleItem } from '../../api/client.js';
import { RailSchedulesTab } from './RailSchedulesTab.js';

export function ScheduleManagement({ version }: { version?: number }) {
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const reload = () => setRefresh(n => n + 1);
  useEffect(() => {
    let current = true;
    pegasApi.listSchedules().then((data) => {
      if (current) { setSchedules(data.schedules); setState('ready'); }
    }).catch(() => { if (current) setState('error'); });
    return () => { current = false; };
  }, [version, refresh]);
  return <div className="h-full overflow-y-auto p-4">
    {state === 'ready' ? <RailSchedulesTab schedules={schedules} onChange={setSchedules} onReload={reload} />
      : state === 'error' ? <button onClick={reload}>加载定时任务失败，重试</button> : <p role="status">正在加载定时任务…</p>}
  </div>;
}
