import React, { useMemo, useState } from 'react';
import type { ToolCategory, ToolStructuredResult } from '@pegas/contracts';
import { classifyTool } from './tool-meta.js';
import { ToolResultBody } from './ToolResultBody.js';

export interface ToolCallItem {
  id: string;
  runId?: string;
  name: string;
  args: string;
  status: 'running' | 'done' | 'failed';
  duration: string;
  exitCode?: number | null;
  progress?: number;
  resultSummary?: string;
  structured?: ToolStructuredResult;
  output: string;
}

export interface RunToolTraceProps {
  tools: ToolCallItem[];
  compact?: boolean;
  runStatus?: string;
  runError?: string | null;
}

export const RunToolTrace: React.FC<RunToolTraceProps> = ({ tools, compact = false, runStatus, runError }) => {
  const [activeCat, setActiveCat] = useState<'all' | ToolCategory>('all');
  const [unfolded, setUnfolded] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const counts = useMemo(() => {
    const map: Partial<Record<ToolCategory, { label: string; count: number }>> = {};
    for (const tc of tools) {
      const m = classifyTool(tc.name);
      map[m.cat] = { label: m.label, count: (map[m.cat]?.count ?? 0) + 1 };
    }
    return map;
  }, [tools]);

  const filtered = activeCat === 'all' ? tools : tools.filter((tc) => classifyTool(tc.name).cat === activeCat);
  const foldLimit = compact ? 4 : 5;
  const shouldFold = activeCat === 'all' && !unfolded && filtered.length > foldLimit;
  const visible = shouldFold ? filtered.slice(-(compact ? 3 : 4)) : filtered;
  const hiddenCount = filtered.length - visible.length;

  const runTerminated = runStatus === 'failed' || runStatus === 'cancelled' || runStatus === 'completed';
  const toolFailed = (tool: ToolCallItem) => tool.status === 'failed'
    || (tool.status === 'running' && (runStatus === 'failed' || runStatus === 'cancelled'));

  const toggleAll = () => {
    const allOpen = tools.every((tc) => expandedIds[tc.id] ?? toolFailed(tc));
    const next: Record<string, boolean> = {};
    for (const tc of tools) next[tc.id] = !allOpen;
    setExpandedIds(next);
    setUnfolded(true);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1">
          <button type="button" onClick={() => setActiveCat('all')} className={`px-2 py-0.5 rounded-md text-[10px] font-medium ${activeCat === 'all' ? 'bg-slate-900 text-white dark:bg-indigo-500' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700'}`}>
            全部 ({tools.length})
          </button>
          {(Object.entries(counts) as Array<[ToolCategory, { label: string; count: number }]>).map(([cat, info]) => (
            <button key={cat} type="button" onClick={() => setActiveCat(cat)} className={`px-2 py-0.5 rounded-md text-[10px] font-medium ${activeCat === cat ? 'bg-slate-900 text-white dark:bg-indigo-500' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700'}`}>
              {info.label} {info.count}
            </button>
          ))}
        </div>
        <button type="button" onClick={toggleAll} className="text-[10px] text-indigo-600 dark:text-indigo-400 hover:underline">
          展开/收起全部结果
        </button>
      </div>

      {hiddenCount > 0 && (
        <button type="button" onClick={() => setUnfolded(true)} className="w-full py-1.5 px-3 rounded-lg border border-dashed border-slate-300 dark:border-slate-700 text-[11px] text-slate-500 hover:text-slate-800 dark:hover:text-slate-200">
          已折叠更早的 {hiddenCount} 个工具调用 · 点击展开完整 Run 轨迹
        </button>
      )}

      <div className="space-y-1.5">
        {visible.map((tc) => {
          const meta = classifyTool(tc.name);
          const isRunning = tc.status === 'running' && !runTerminated;
          const isFailed = toolFailed(tc);
          const effectiveOutput = tc.output || (isFailed ? (runError || '任务已中止，该工具调用未完成（详情请查看任务失败日志）。') : '');
          const isOpen = expandedIds[tc.id] ?? isFailed;
          return (
            <div key={tc.id} className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 overflow-hidden">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setExpandedIds((prev) => ({ ...prev, [tc.id]: !(prev[tc.id] ?? isFailed) }))}
                className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800/60"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`px-1.5 py-0.5 rounded-md text-[10px] font-medium shrink-0 ${isFailed ? 'bg-rose-50 text-rose-600 dark:bg-rose-950 dark:text-rose-400' : meta.badgeCls}`}>
                    {meta.label}
                  </span>
                  <span className="font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200 shrink-0">{tc.name}</span>
                  <span className="font-mono text-[11px] text-slate-500 truncate">{tc.args}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0 text-[10px] font-mono">
                  {tc.resultSummary && <span className={`px-1.5 py-0.5 rounded-md ${isFailed ? 'bg-rose-50 text-rose-700' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}>{tc.resultSummary}</span>}
                  <span className={isFailed ? 'text-rose-600' : isRunning ? 'text-indigo-600' : 'text-slate-400'}>
                    {isFailed ? `exit ${tc.exitCode ?? 1}` : isRunning ? '执行中' : tc.duration}
                  </span>
                </div>
              </button>
              {isOpen && <ToolResultBody structured={tc.structured} fallbackOutput={effectiveOutput} isRunning={isRunning} isFailed={isFailed} />}
            </div>
          );
        })}
      </div>
    </div>
  );
};
