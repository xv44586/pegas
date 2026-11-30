import React, { useEffect, useState } from 'react';
import { ThumbsDown, ThumbsUp, Sun, ChevronRight } from 'lucide-react';
import type { RunFeedback, RunFeedbackSummary, Task } from '@pegas/contracts';
import { pegasApi, type DailyBriefingPayload } from '../api/client.js';

const REASON_LABELS: Record<string, string> = {
  wrong_route: '路由错了',
  missing_context: '上下文缺了',
  wrong_tool: '工具用错了',
  missed_requirement: '未按要求改',
  over_edited: '过度改动',
};

export interface BriefingPageProps {
  tasks: Task[];
  onOpenTask: (task: Task) => void;
}

export const BriefingPage: React.FC<BriefingPageProps> = ({ tasks, onOpenTask }) => {
  const [data, setData] = useState<DailyBriefingPayload | null>(null);
  const [downItems, setDownItems] = useState<RunFeedback[]>([]);
  const [fbSummary, setFbSummary] = useState<RunFeedbackSummary | null>(null);

  useEffect(() => {
    pegasApi.getBriefing().then((r) => setData(r.briefing)).catch(() => setData(null));
    pegasApi
      .listOpsFeedback({ rating: 'down', limit: 20 })
      .then((r) => {
        setDownItems(r.items ?? []);
        setFbSummary(r.summary ?? null);
      })
      .catch(() => undefined);
  }, []);

  const summary = fbSummary ?? data?.feedbackSummary ?? null;
  const reviewItems = downItems.length > 0 ? downItems : (data?.harnessFeedback?.recentDown ?? []);

  return (
    <div className="h-full overflow-y-auto clean-scroll px-4 sm:px-6 py-6">
      <div className="max-w-[880px] mx-auto space-y-6">
        <div>
          <h1 className="t-heading m-0 flex items-center gap-2" style={{ color: 'var(--ink)' }}>
            <Sun size={19} strokeWidth={1.6} style={{ color: 'var(--warn)' }} />
            <span>每日简报与 Harness 复盘</span>
          </h1>
          <p className="t-sm m-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>
            按天汇总昨日交付、待处理事项、近 24 小时花费，以及用于持续打磨 Router / Profile / 工具链的人工评测样本。
          </p>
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

        {/* AO-08 Harness Run Feedback Review Log */}
        <section className="studio-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="t-body font-semibold" style={{ color: 'var(--ink)' }}>Harness 人工评测复盘日志</div>
              <div className="t-sm" style={{ color: 'var(--ink-3)' }}>
                集中抽查所有负向 Run 样本，关联执行器、角色与上下文快照以持续演进系统。
              </div>
            </div>
            {summary && (
              <div className="flex items-center gap-2 t-sm t-num">
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full" style={{ background: 'var(--ok-soft)', color: 'var(--ok)' }}>
                  <ThumbsUp size={13} strokeWidth={1.7} />
                  <span>{summary.upCount}</span>
                </span>
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full" style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}>
                  <ThumbsDown size={13} strokeWidth={1.7} />
                  <span>{summary.downCount}</span>
                </span>
              </div>
            )}
          </div>

          {summary && Object.keys(summary.reasonCounts).length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(summary.reasonCounts).map(([reason, count]) => (
                <span key={reason} className="px-2.5 py-1 rounded-full studio-well t-sm t-num" style={{ color: 'var(--ink-2)' }}>
                  {REASON_LABELS[reason] ?? reason} · {count}
                </span>
              ))}
            </div>
          )}

          {reviewItems.length > 0 ? (
            <div className="space-y-2.5">
              {reviewItems.map((fb) => {
                const linked = fb.taskId ? tasks.find((t) => t.id === fb.taskId) : undefined;
                return (
                  <div key={fb.id} className="studio-well p-3.5 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 t-sm">
                        <span className="t-mono font-medium" style={{ color: 'var(--ink)' }}>{fb.runId}</span>
                        {fb.executorId && <span className="t-mono" style={{ color: 'var(--ink-3)' }}>· {fb.executorId}</span>}
                        {fb.workerProfile && <span style={{ color: 'var(--ink-3)' }}>· {fb.workerProfile}</span>}
                      </div>
                      <span className="t-sm t-num" style={{ color: 'var(--ink-3)' }}>{fb.updatedAt.slice(0, 16).replace('T', ' ')}</span>
                    </div>
                    {fb.reasons.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {fb.reasons.map((r) => (
                          <span key={r} className="px-2.5 py-0.5 rounded-full t-sm" style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}>
                            {REASON_LABELS[r] ?? r}
                          </span>
                        ))}
                      </div>
                    )}
                    {fb.note && <div className="t-sm" style={{ color: 'var(--ink)' }}>{fb.note}</div>}
                    {linked && (
                      <div className="pt-0.5">
                        <button
                          type="button"
                          onClick={() => onOpenTask(linked)}
                          className="inline-flex items-center gap-1 t-sm font-medium hover:underline"
                          style={{ color: 'var(--brand)' }}
                        >
                          <span>打开对应单事档案：{linked.title}</span>
                          <ChevronRight size={14} strokeWidth={1.6} />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="studio-well px-4 py-6 text-center t-sm" style={{ color: 'var(--ink-3)' }}>
              暂无负向评测样本；在任意交付卡或回复底部点踩并选择归因即可自动沉淀至此。
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
