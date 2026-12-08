import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Sun } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import { pegasApi, type DailyBriefingPayload } from '../../api/client.js';
import { PegasAvatar } from '../PegasAvatar.js';

export interface DailyBriefingCardProps {
  onOpenTask: (task: Task) => void;
  dismissible?: boolean;
  defaultExpanded?: boolean;
  showEmptyState?: boolean;
}

export const DailyBriefingCard: React.FC<DailyBriefingCardProps> = ({
  onOpenTask,
  dismissible = true,
  defaultExpanded = false,
  showEmptyState = false,
}) => {
  const [data, setData] = useState<DailyBriefingPayload | null>(null);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let active = true;
    pegasApi.getBriefing().then((res) => {
      if (active) setData(res.briefing ?? null);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  if ((dismissible && dismissed) || !data) return null;
  const hasActivity = data.waitingCount > 0 || data.runningCount > 0 || data.byProject.length > 0 || data.yesterdaySpendUsd > 0;
  if (!hasActivity) {
    if (!showEmptyState) return null;
    return (
      <section className="studio-well px-4 py-3.5 text-center t-xs" style={{ color: 'var(--ink-3)' }} data-testid="daily-briefing-card">
        暂无今日早报动态
      </section>
    );
  }

  return (
    <section
      className="studio-card p-3.5 space-y-2.5"
      aria-label="Pegas 每日早报"
      data-testid="daily-briefing-card"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <PegasAvatar size={22} />
          <Sun size={14} style={{ color: 'var(--warn)' }} className="shrink-0" />
          <span className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>每日早报</span>
          <span className="t-xs t-num" style={{ color: 'var(--ink-3)' }}>
            待拍板 {data.waitingCount} · 进行中 {data.runningCount} · 昨日 ${data.yesterdaySpendUsd.toFixed(4)}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {data.byProject.length > 0 && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg hover-soft t-xs"
              style={{ color: 'var(--ink-2)' }}
            >
              {expanded ? '收起' : '展开'}
              {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          )}
          {dismissible && (
            <button
              type="button"
              onClick={() => setDismissed(true)}
              className="px-2 py-1 rounded-lg hover-soft t-xs"
              style={{ color: 'var(--ink-3)' }}
            >
              知道了
            </button>
          )}
        </div>
      </div>

      {expanded && data.byProject.length > 0 && (
        <div className="pt-2 border-t space-y-2" style={{ borderColor: 'var(--border)' }}>
          {data.byProject.map((group) => (
            <div key={group.project.id} className="space-y-1">
              <div className="t-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                {group.project.name}
                <span className="font-normal ml-2" style={{ color: 'var(--ink-3)' }}>
                  待拍板 {group.waiting.length} · 进行中 {group.running.length} · 近 24h 完成 {group.completedRecent.length}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[...group.waiting, ...group.running, ...group.completedRecent.slice(0, 3)].map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => onOpenTask(t)}
                    className="px-2.5 py-1 rounded-lg studio-well hover-soft t-xs truncate max-w-[260px]"
                    style={{ color: 'var(--ink)' }}
                  >
                    {t.title}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
