import React, { useState } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import type { Task, TaskLivenessSnapshot } from '@pegas/contracts';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { DotMatrixLoader, formatElapsed, healthMeta } from './DotMatrixLoader.js';
import type { ActivityEntry } from './run-activity-grouping.js';
import { LiveActivityStream } from './RunActivityStream.js';

export interface RunPlanCardProps {
  task: Task;
  projectName?: string;
  started: boolean;
  tools: ToolCallItem[];
  activity?: ActivityEntry[];
  liveness?: TaskLivenessSnapshot;
  onOpenArchive: () => void;
  onProbeNow?: () => void;
}

export const RunPlanCard: React.FC<RunPlanCardProps> = ({
  task,
  projectName,
  started,
  tools,
  activity = [],
  liveness,
  onOpenArchive,
  onProbeNow,
}) => {
  const [collapsed, setCollapsed] = useState(false);

  const runningTool = [...tools].reverse().find((t) => t.status === 'running');
  const workerStatus = task.status === 'queued' ? '排队中' : started ? '执行中' : '启动中';
  const currentPhase =
    liveness?.currentPhase ||
    (runningTool ? `正在执行 ${runningTool.name}` : started ? '思考与规划中…' : workerStatus);
  const hMeta = healthMeta(liveness?.health);

  return (
    <article className="pl-3.5 border-l-2 space-y-2.5 py-0.5" style={{ borderColor: 'var(--brand)' }}>
      {/* Lightweight task presence header: clear status without intrusive card chrome */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <DotMatrixLoader />
          <span className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>{task.title}</span>
          <span className="t-sm t-mono shrink-0" style={{ color: 'var(--ink-3)' }}>
            {projectName ? `${projectName} · ` : ''}{task.executorId} · {workerStatus}
            {liveness ? ` ${formatElapsed(liveness.elapsedSec)}` : ''}
          </span>
        </div>
        <div className="flex items-center gap-2.5 shrink-0 t-sm" style={{ color: 'var(--ink-3)' }}>
          {onProbeNow && (
            <button
              type="button"
              onClick={onProbeNow}
              title={`Watchdog：${hMeta.label}（点击立即巡检）`}
              className="p-1 rounded hover-soft tr-fast"
              style={{ color: 'var(--ink-3)' }}
            >
              <RefreshCw size={13} strokeWidth={1.6} />
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            data-open={String(!collapsed)}
            className="disclosure-row inline-flex items-center gap-1"
          >
            <span>{collapsed ? '展开过程' : '收起'}</span>
            <span className="disclosure-chevron inline-flex items-center">
              <ChevronRight size={13} strokeWidth={1.7} />
            </span>
          </button>
          <button type="button" onClick={onOpenArchive} className="hover:underline" style={{ color: 'var(--ink-2)' }}>
            完整档案
          </button>
        </div>
      </div>

      {/* Live progressive activity stream (default open while running, calm & unobtrusive) */}
      {!collapsed ? (
        activity.length > 0 ? (
          <LiveActivityStream entries={activity} />
        ) : (
          <div className="t-sm" style={{ color: 'var(--ink-3)' }}>{currentPhase}</div>
        )
      ) : (
        <div className="t-sm truncate" style={{ color: 'var(--ink-3)' }}>
          {currentPhase}{tools.length > 0 ? ` · 已执行 ${tools.length} 次工具调用` : ''}
        </div>
      )}
    </article>
  );
};
