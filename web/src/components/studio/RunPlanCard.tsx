import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Layers, Activity, RefreshCw } from 'lucide-react';
import type { Task, TaskLivenessSnapshot } from '@pegas/contracts';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { DotMatrixLoader, formatElapsed, healthMeta } from './DotMatrixLoader.js';

export interface RunPlanCardProps {
  task: Task;
  projectName?: string;
  started: boolean;
  tools: ToolCallItem[];
  liveness?: TaskLivenessSnapshot;
  onOpenArchive: () => void;
  onProbeNow?: () => void;
}

export const RunPlanCard: React.FC<RunPlanCardProps> = ({
  task,
  projectName,
  started,
  tools,
  liveness,
  onOpenArchive,
  onProbeNow,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [showContextList, setShowContextList] = useState(false);

  const runningTool = [...tools].reverse().find((t) => t.status === 'running');
  const doneCount = tools.filter((t) => t.status === 'done').length;
  const totalSteps = Math.max(1, tools.length || 1);
  const workerStatus = task.status === 'queued' ? '等待 Worker 槽位' : started ? 'Worker 已启动' : '正在启动 Worker';
  const currentPhase =
    liveness?.currentPhase ||
    (runningTool ? `正在执行 ${runningTool.name}` : started ? '等待 Worker 输出' : workerStatus);
  const hMeta = healthMeta(liveness?.health);
  const agoLabel = liveness ? `${liveness.lastActivityAgoSec} 秒前有输出` : '实时连接中';

  if (collapsed) {
    return (
      <div className="studio-card px-4 py-2.5 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="flex items-center gap-2.5 min-w-0 flex-1 text-left"
        >
          <DotMatrixLoader />
          <span className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>{task.title}</span>
          <span className="t-sm truncate hidden sm:inline" style={{ color: 'var(--ink-3)' }}>
            · {currentPhase} · {agoLabel}
          </span>
        </button>
        <div className="flex items-center gap-2 shrink-0">
          <span className="t-sm t-num" style={{ color: hMeta.color }}>{hMeta.label}</span>
          <button
            type="button"
            onClick={onOpenArchive}
            className="px-3 py-1 btn-sec t-sm font-medium"
          >
            完整档案
          </button>
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            className="p-1 rounded-full hover-soft"
            style={{ color: 'var(--ink-3)' }}
            aria-label="展开运行计划卡"
          >
            <ChevronDown size={15} strokeWidth={1.6} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="studio-card p-4 sm:p-5 space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <DotMatrixLoader />
          <div className="min-w-0">
            <div className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>{task.title}</div>
            <div className="t-sm t-num truncate" style={{ color: 'var(--ink-3)' }}>
              {projectName ? `${projectName} · ` : ''}{task.executorId} · {workerStatus}
              {started ? ` · 步骤 ${doneCount}/${totalSteps}` : ''}
              {liveness ? ` · 已运行 ${formatElapsed(liveness.elapsedSec)}` : ''}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {onProbeNow && (
            <button
              type="button"
              onClick={onProbeNow}
              title="立即触发 Watchdog 探针"
              className="p-1.5 rounded-full hover-soft tr-fast"
              style={{ color: 'var(--ink-3)' }}
            >
              <RefreshCw size={14} strokeWidth={1.6} />
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            className="px-2.5 py-1 rounded-full hover-soft t-sm tr-fast"
            style={{ color: 'var(--ink-3)' }}
          >
            收拢
          </button>
        </div>
      </div>

      {/* Collapsible context/tools read summary */}
      <div className="studio-well px-3.5 py-2">
        <button
          type="button"
          onClick={() => setShowContextList((v) => !v)}
          className="w-full flex items-center justify-between t-sm"
          style={{ color: 'var(--ink-2)' }}
        >
          <span className="inline-flex items-center gap-2">
            <Layers size={14} strokeWidth={1.6} />
            <span>已关联项目上下文与 {tools.length} 次工具调用</span>
          </span>
          {showContextList ? <ChevronDown size={14} strokeWidth={1.6} /> : <ChevronRight size={14} strokeWidth={1.6} />}
        </button>
        {showContextList && (
          <div className="mt-2 pt-2 border-t space-y-1 t-sm t-mono" style={{ borderColor: 'var(--border)', color: 'var(--ink-3)' }}>
            {tools.length > 0 ? (
              tools.slice(-6).map((t) => (
                <div key={t.id} className="flex items-center justify-between gap-2">
                  <span className="truncate">{t.name}: {t.resultSummary || t.args}</span>
                  <span className="shrink-0">{t.status === 'done' ? '完成' : t.status === 'failed' ? '失败' : '运行中'}</span>
                </div>
              ))
            ) : (
              <div>已加载常驻记忆 (pinned.md) 与任务目标，等待首批工具事件…</div>
            )}
          </div>
        )}
      </div>

      {/* Raised White Current-Step Focus Card */}
      <div
        className="rounded-[14px] px-3.5 py-3 flex flex-wrap items-center justify-between gap-2.5"
        style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-btn-secondary)' }}
      >
        <div className="min-w-0 space-y-0.5">
          <div className="t-sm font-medium truncate" style={{ color: 'var(--ink)' }}>{currentPhase}</div>
          <div className="t-sm t-num flex items-center gap-2" style={{ color: 'var(--ink-3)' }}>
            <Activity size={13} strokeWidth={1.6} style={{ color: hMeta.color }} />
            <span style={{ color: hMeta.color }}>{hMeta.label}</span>
            <span>· {agoLabel}</span>
          </div>
        </div>
        <button type="button" onClick={onOpenArchive} className="px-3.5 py-1.5 btn-sec t-sm font-medium shrink-0">
          打开完整档案
        </button>
      </div>
    </div>
  );
};
