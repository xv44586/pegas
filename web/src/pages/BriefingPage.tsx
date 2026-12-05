import React, { useEffect, useState } from 'react';
import { Sun } from 'lucide-react';
import { pegasApi, type DailyBriefingPayload } from '../api/client.js';

export const BriefingPage: React.FC = () => {
  const [data, setData] = useState<DailyBriefingPayload | null>(null);

  useEffect(() => {
    pegasApi.getBriefing().then((r) => setData(r.briefing)).catch(() => setData(null));
  }, []);

  return (
    <div className="h-full overflow-y-auto clean-scroll px-4 sm:px-6 py-6">
      <div className="max-w-[880px] mx-auto space-y-6">
        <div>
          <h1 className="t-heading m-0 flex items-center gap-2" style={{ color: 'var(--ink)' }}>
            <Sun size={19} strokeWidth={1.6} style={{ color: 'var(--warn)' }} />
            <span>每日简报</span>
          </h1>
        </div>

        {/* KPI Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
          <div className="studio-card p-4 space-y-1">
            <div className="t-sm" style={{ color: 'var(--ink-3)' }}>进行中事项</div>
            <div className="t-heading t-num" style={{ color: 'var(--ink)' }}>{data?.runningCount ?? 0}</div>
          </div>
          <div className="studio-card p-4 space-y-1">
            <div className="t-sm" style={{ color: 'var(--ink-3)' }}>等待你拍板</div>
            <div className="t-heading t-num" style={{ color: 'var(--warn)' }}>{data?.waitingCount ?? 0}</div>
          </div>
          <div className="studio-card p-4 space-y-1">
            <div className="t-sm" style={{ color: 'var(--ink-3)' }}>近 24 小时花费</div>
            <div className="t-heading t-num" style={{ color: 'var(--ink)' }}>
              ${Number(data?.yesterdaySpendUsd ?? 0).toFixed(4)}
            </div>
          </div>
        </div>

        {/* Project Delivery Summary */}
        <section className="studio-card p-5 space-y-3.5">
          <div className="t-body font-semibold" style={{ color: 'var(--ink)' }}>分项目进展</div>
          {data && data.byProject.length > 0 ? (
            <div className="grid gap-3 sm:grid-cols-2">
              {data.byProject.map((bp) => (
                <div key={bp.project.id} className="studio-well p-4 space-y-1.5">
                  <div className="t-body font-semibold" style={{ color: 'var(--ink)' }}>{bp.project.name}</div>
                  <div className="t-sm t-num" style={{ color: 'var(--ink-2)' }}>
                    进行中 {bp.running.length} · 待处理 {bp.waiting.length} · 昨日完成 {bp.completedRecent.length}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="studio-well px-4 py-6 text-center t-sm" style={{ color: 'var(--ink-3)' }}>
              {data ? '近 24 小时暂无按项目聚合的任务进展。' : '连接本地 Pegas 服务后自动加载每日简报。'}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
