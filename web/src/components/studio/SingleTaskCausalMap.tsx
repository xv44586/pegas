import React, { useMemo, useState } from 'react';
import type { Task, TaskLivenessSnapshot } from '@pegas/contracts';
import type { TaskDetailPayload } from '../../api/client.js';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { computeCausalLineage, type CausalMapEdge, type CausalMapNode } from './causal-map-types.js';
import { DotMatrixLoader, taskStatusLabel } from './DotMatrixLoader.js';

export interface SingleTaskCausalMapProps {
  task: Task;
  detail: TaskDetailPayload | null;
  tools: ToolCallItem[];
  liveness?: TaskLivenessSnapshot;
  onJumpTab: (tab: 'history' | 'artifacts' | 'audit') => void;
}

export const SingleTaskCausalMap: React.FC<SingleTaskCausalMapProps> = ({
  task,
  detail,
  tools,
  liveness,
  onJumpTab,
}) => {
  const [selectedId, setSelectedId] = useState<string>('');
  const isRun = task.status === 'running';
  const isStalled = liveness?.health === 'stalled';
  const runCount = Math.max(1, detail?.runs.length ?? 1);
  const artifactCount = detail?.artifacts.length ?? 0;
  const tokTotal = detail?.contextSnapshot?.tokenBreakdown?.total ?? 0;

  const nodes: CausalMapNode[] = useMemo(() => [
    { id: 'in-intent', col: 0, row: 0, title: '原始委托意图', sub: task.createdAt.slice(11, 16), kind: '输入', status: 'completed', desc: task.clarifiedGoal || task.intent, jumpTab: 'history' },
    { id: 'in-mem', col: 0, row: 1, title: '常驻记忆 pinned.md', sub: '自动相关性注入', kind: '记忆', status: 'completed', desc: detail?.contextSnapshot?.userPreferences ? '已加载用户偏好与项目规则，保持 KV-Cache 冻结一致。' : '已按任务上下文自动注入可用常驻记忆。', jumpTab: 'audit' },
    { id: 'in-ctx', col: 0, row: 2, title: '冻结 Context 快照', sub: tokTotal > 0 ? `${tokTotal.toLocaleString()} tok` : '5 段分布', kind: '上下文', status: 'completed', desc: '冻结 System / Memory / Tools / History / Tool Results 五段上下文分布。', jumpTab: 'audit' },

    { id: 'ex-run1', col: 1, row: 0, title: `Run #1 · ${task.executorId}`, sub: `${tools.length} 次工具调用`, kind: '执行轮次', status: isRun && runCount === 1 ? 'running' : 'completed', desc: detail?.runs[0]?.summary || '主执行轮次推进并落库结构化工具调用与审计轨迹。', jumpTab: 'history' },
    { id: 'ex-gate', col: 1, row: 1, title: isStalled ? 'Watchdog 告警门控' : task.status === 'waiting_approval' ? '人工审批门控' : 'Watchdog 60s 巡检', sub: isStalled ? '沉默超阈 · 待恢复' : liveness ? `${liveness.lastActivityAgoSec}s 前活跃` : '抗噪静默守护', kind: '巡检与门控', status: isStalled ? 'stalled' : task.status === 'waiting_approval' ? 'waiting_approval' : 'completed', desc: liveness?.watchdogNote || 'Watchdog 定期探测进程存活与租约状态，正常推进零打扰，异常自动升级恢复决策卡。', jumpTab: 'history' },
    { id: 'ex-cur', col: 1, row: 2, title: runCount > 1 ? `续跑 Run #${runCount}` : '当前推进阶段', sub: liveness?.currentPhase || taskStatusLabel(task.status), kind: '当前态', status: isStalled ? 'stalled' : task.status, desc: liveness?.tailPreview || detail?.runs[0]?.summary || '任务最新执行状态与断点恢复结果。', jumpTab: 'history' },

    { id: 'out-diff', col: 2, row: 0, title: '工作区变更与产物', sub: `${artifactCount} 份已登记产物`, kind: '交付产物', status: artifactCount > 0 ? 'completed' : 'idle', desc: '汇总代码 Diff、截图、流程图、录屏与测试报告供全宽验收。', jumpTab: 'artifacts' },
    { id: 'out-audit', col: 2, row: 1, title: '结构化工具与审计', sub: `${detail?.audit.length ?? 0} 条审计轨迹`, kind: '技术审计', status: 'completed', desc: '完整记录每次工具输入/输出、AutoGuard 判定与上下文快照。', jumpTab: 'audit' },
    { id: 'out-eval', col: 2, row: 2, title: '验收与 Harness 反馈', sub: task.mergedAt ? '已验收合并' : '支持赞/踩归因', kind: '闭环评测', status: task.mergedAt ? 'completed' : 'idle', desc: '一键验收合并并标记正向/负向评测，沉淀至简报复盘优化 Router 与 Profile。', jumpTab: 'history' },
  ], [task, detail, tools.length, liveness, isRun, isStalled, runCount, artifactCount, tokTotal]);

  const edges: CausalMapEdge[] = useMemo(() => [
    { from: 'in-intent', to: 'ex-run1', active: isRun },
    { from: 'in-mem', to: 'ex-run1', active: isRun },
    { from: 'in-ctx', to: 'ex-run1', active: false },
    { from: 'ex-run1', to: 'ex-gate', active: isRun },
    { from: 'ex-gate', to: 'ex-cur', active: isRun },
    { from: 'ex-cur', to: 'out-diff', active: isRun },
    { from: 'ex-cur', to: 'out-audit', active: isRun },
    { from: 'ex-cur', to: 'out-eval', active: false },
  ], [isRun]);

  const colX = [12, 278, 566];
  const colW = [200, 222, 206];
  const rowH = 84;
  const pos: Record<string, { x: number; y: number; w: number; h: number; cy: number }> = {};
  for (const n of nodes) {
    const x = colX[n.col]!;
    const y = 14 + n.row * rowH;
    pos[n.id] = { x, y, w: colW[n.col]!, h: 60, cy: y + 30 };
  }

  const defaultSel = isStalled || task.status === 'waiting_approval' ? 'ex-gate' : isRun ? 'ex-cur' : 'out-diff';
  const activeSelId = nodes.some((n) => n.id === selectedId) ? selectedId : defaultSel;
  const selNode = nodes.find((n) => n.id === activeSelId) ?? nodes[0]!;
  const { litNodes, litEdges } = useMemo(() => computeCausalLineage(activeSelId, edges), [activeSelId, edges]);

  return (
    <div className="space-y-4">
      <div>
        <div className="t-body font-semibold" style={{ color: 'var(--ink)' }}>单事因果脉络图（Single-Task Map）</div>
        <div className="t-sm" style={{ color: 'var(--ink-3)' }}>点击任意节点高亮「{task.title}」内部完整上下游因果链</div>
      </div>

      <div className="studio-well p-3.5 overflow-x-auto clean-scroll">
        <div className="min-w-[784px]">
          <div className="grid grid-cols-[200px_66px_222px_66px_206px] pb-1.5 px-3 t-sm font-medium" style={{ color: 'var(--ink-3)' }}>
            <span>输入与记忆 · 3</span><span /><span>执行与决策 · 3</span><span /><span>产物与闭环 · 3</span>
          </div>
          <div className="relative w-[784px] h-[266px]">
            <svg viewBox="0 0 784 266" className="absolute inset-0 w-full h-full pointer-events-none">
              {edges.map((e, idx) => {
                const a = pos[e.from]!;
                const b = pos[e.to]!;
                const isLit = litEdges.has(idx);
                let d: string;
                let arrow: string | null = null;
                if (a.x === b.x) {
                  // Strictly vertical downward straight line with arrow for middle-column sequence
                  const cx = a.x + a.w / 2;
                  const y1 = a.y + a.h;
                  const y2 = b.y;
                  d = `M ${cx} ${y1} L ${cx} ${y2 - 3}`;
                  arrow = `M ${cx - 3.5} ${y2 - 7} L ${cx} ${y2 - 2} L ${cx + 3.5} ${y2 - 7}`;
                } else {
                  const x1 = a.x + a.w;
                  const y1 = a.cy;
                  const x2 = b.x;
                  const y2 = b.cy;
                  const dx = (x2 - x1) * 0.52;
                  d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                }
                return (
                  <g key={`${e.from}-${e.to}`}>
                    <path d={d} fill="none" stroke={isLit ? 'var(--brand)' : 'var(--border-strong)'} strokeWidth={isLit ? 2 : 1.2} opacity={isLit ? 0.92 : 0.42} />
                    {arrow && <path d={arrow} fill="none" stroke={isLit ? 'var(--brand)' : 'var(--border-strong)'} strokeWidth={isLit ? 1.8 : 1.2} strokeLinecap="round" strokeLinejoin="round" opacity={isLit ? 0.92 : 0.45} />}
                    {isLit && e.active && <path d={d} fill="none" stroke="var(--brand)" strokeWidth={3} strokeLinecap="round" className="edge-flow" />}
                  </g>
                );
              })}
            </svg>

            {nodes.map((n) => {
              const p = pos[n.id]!;
              const isSel = n.id === activeSelId;
              const isLit = litNodes.has(n.id);
              const isWarn = n.status === 'waiting_approval' || n.status === 'clarifying';
              const isDanger = n.status === 'stalled' || n.status === 'failed';
              return (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => setSelectedId(n.id)}
                  className="absolute rounded-[14px] px-3 py-2 flex items-center justify-between gap-2 text-left tr-fast tactile"
                  style={{
                    left: p.x,
                    top: p.y,
                    width: p.w,
                    height: p.h,
                    background: 'var(--bg-surface)',
                    opacity: isLit ? 1 : 0.52,
                    boxShadow: isSel ? '0 0 0 2px var(--brand), 0 6px 16px rgba(30, 106, 241, 0.16)' : 'var(--shadow-btn-secondary)',
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>{n.title}</div>
                    <div className="t-sm truncate" style={{ color: isDanger ? 'var(--danger)' : isWarn ? 'var(--warn)' : 'var(--ink-3)' }}>{n.sub}</div>
                  </div>
                  <span className="shrink-0 flex items-center">
                    {n.status === 'running' ? (
                      <DotMatrixLoader />
                    ) : isDanger ? (
                      <span className="w-2 h-2 rounded-full" style={{ background: 'var(--danger)' }} />
                    ) : isWarn ? (
                      <span className="w-2 h-2 rounded-full" style={{ background: 'var(--warn)' }} />
                    ) : n.status === 'completed' ? (
                      <span className="w-2 h-2 rounded-full" style={{ background: 'var(--ok)' }} />
                    ) : (
                      <span className="w-2 h-2 rounded-full" style={{ background: 'var(--border-strong)' }} />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="studio-well p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0 space-y-1 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="px-2.5 py-0.5 rounded-full t-sm font-medium" style={{ background: 'var(--bg-surface)', color: 'var(--ink-2)' }}>{selNode.kind}</span>
            <span className="t-body font-semibold" style={{ color: 'var(--ink)' }}>{selNode.title}</span>
          </div>
          <div className="t-sm" style={{ color: 'var(--ink-2)' }}>{selNode.desc}</div>
        </div>
        {selNode.jumpTab && (
          <button type="button" onClick={() => onJumpTab(selNode.jumpTab!)} className="px-4 py-1.5 btn-ink t-sm font-medium whitespace-nowrap shrink-0">
            直达对应详情
          </button>
        )}
      </div>
    </div>
  );
};
