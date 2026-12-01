import React, { useMemo, useState } from 'react';
import type { Project, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import { computeCausalLineage, type CausalMapEdge, type CausalMapNode } from './causal-map-types.js';
import { DotMatrixLoader, taskStatusLabel } from './DotMatrixLoader.js';

export interface GlobalTaskMapProps {
  tasks: Task[];
  projects: Project[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  onOpenTask: (task: Task) => void;
}

export const GlobalTaskMap: React.FC<GlobalTaskMapProps> = ({
  tasks,
  projects,
  livenessByTask,
  onOpenTask,
}) => {
  const displayTasks = useMemo(() => tasks.slice(0, 5), [tasks]);
  const [selectedId, setSelectedId] = useState<string>('');

  const { nodes, edges, height, pos } = useMemo(() => {
    const srcNodes: CausalMapNode[] = [
      { id: 'src-chat', col: 0, row: 0, title: '主对话流', sub: '零归类入口', kind: '触发源', status: 'active', desc: '随口提问与委托由 Pure Router 实时分流至后台事项。' },
      { id: 'src-wd', col: 0, row: 1, title: 'Task Watchdog', sub: '60s 轻量探针', kind: '系统守卫', status: 'active', desc: '定期巡检活跃进程存活与输出间隔，沉默超阈自动升级决策卡。' },
      { id: 'src-proj', col: 0, row: 2, title: projects[0]?.name ?? '独立工作区', sub: `${projects.length} 个已登记项目`, kind: '项目锚点', status: 'idle', desc: '后台自动按相关性绑定工作区路径与记忆，不打扰日常输入。' },
    ];

    const taskNodes: CausalMapNode[] =
      displayTasks.length > 0
        ? displayTasks.map((t, idx) => {
            const snap = livenessByTask[t.id];
            return {
              id: `tk-${t.id}`,
              col: 1,
              row: idx,
              title: t.title,
              sub: `${t.executorId} · ${snap?.health === 'stalled' ? '疑似卡死' : taskStatusLabel(t.status)}`,
              kind: '一等公民 Task',
              status: snap?.health === 'stalled' ? 'stalled' : t.status,
              desc: snap?.currentPhase || t.clarifiedGoal || t.intent,
              taskId: t.id,
            };
          })
        : [
            { id: 'tk-empty', col: 1, row: 0, title: '暂无后台事项', sub: '在对话流派发任务即自动呈现', kind: '一等公民 Task', status: 'idle', desc: '任何需要动手执行的委托都会成为可追溯的一等公民 Task。' },
          ];

    const execIds = Array.from(new Set(displayTasks.map((t) => t.executorId))).slice(0, 3);
    if (execIds.length === 0) execIds.push('builtin');
    const rightNodes: CausalMapNode[] = [
      ...execIds.map((ex, idx) => ({
        id: `ex-${ex}`,
        col: 2 as const,
        row: idx,
        title: `${ex} 执行器`,
        sub: '私有目录隔离',
        kind: '执行器',
        status: displayTasks.some((t) => t.executorId === ex && t.status === 'running') ? 'running' : 'idle',
        desc: '负责独立运行后台 Task 并经 AutoGuard 四层风控与污点追踪守卫边界。',
      })),
      {
        id: 'ex-mem',
        col: 2,
        row: execIds.length,
        title: '常驻记忆与交付',
        sub: 'pinned.md + FTS5',
        kind: '知识与闭环',
        status: 'active',
        desc: '自动注入冻结 5 段上下文，交付后支持视觉验收与 Run 级评测复盘。',
      },
    ];

    const allNodes = [...srcNodes, ...taskNodes, ...rightNodes];
    const allEdges: CausalMapEdge[] = [];
    for (const tn of taskNodes) {
      if (tn.id === 'tk-empty') {
        allEdges.push({ from: 'src-chat', to: tn.id, active: false, label: '等待派发' });
        allEdges.push({ from: 'src-wd', to: tn.id, active: false, label: '60s 巡检就绪' });
        allEdges.push({ from: 'src-proj', to: tn.id, active: false, label: '自动匹配项目' });
        allEdges.push({ from: tn.id, to: rightNodes[0]!.id, active: false, label: '执行器就绪' });
        allEdges.push({ from: tn.id, to: 'ex-mem', active: false, label: '记忆与产物' });
        continue;
      }
      const rawTask = displayTasks.find((t) => `tk-${t.id}` === tn.id);
      const isRun = rawTask?.status === 'running';
      allEdges.push({ from: 'src-chat', to: tn.id, active: isRun, label: 'Router 派发' });
      if (isRun || rawTask?.status === 'waiting_approval' || rawTask?.status === 'waiting_continue') {
        allEdges.push({ from: 'src-wd', to: tn.id, active: isRun, label: '60s 巡检' });
      }
      if (rawTask?.projectId) {
        allEdges.push({ from: 'src-proj', to: tn.id, active: false, label: '项目绑定' });
      }
      const exNodeId = `ex-${rawTask?.executorId ?? execIds[0]}`;
      if (rightNodes.some((r) => r.id === exNodeId)) {
        allEdges.push({ from: tn.id, to: exNodeId, active: isRun, label: isRun ? '执行中' : taskStatusLabel(rawTask?.status ?? 'completed') });
      }
      allEdges.push({ from: tn.id, to: 'ex-mem', active: isRun, label: '记忆与产物' });
    }

    const colX = [16, 304, 636];
    const colW = [202, 248, 212];
    const rowH = 74;
    const maxRows = Math.max(srcNodes.length, taskNodes.length, rightNodes.length);
    const totalH = Math.max(260, 32 + maxRows * rowH);
    const positions: Record<string, { x: number; y: number; w: number; h: number; cy: number }> = {};
    for (const n of allNodes) {
      const x = colX[n.col]!;
      const y = 16 + n.row * rowH;
      positions[n.id] = { x, y, w: colW[n.col]!, h: 58, cy: y + 29 };
    }
    return { nodes: allNodes, edges: allEdges, height: totalH, pos: positions };
  }, [displayTasks, projects, livenessByTask]);

  const activeSelId = nodes.some((n) => n.id === selectedId) ? selectedId : (nodes.find((n) => n.col === 1)?.id ?? nodes[0]!.id);
  const selNode = nodes.find((n) => n.id === activeSelId) ?? nodes[0]!;
  const { litNodes, litEdges } = useMemo(() => computeCausalLineage(activeSelId, edges), [activeSelId, edges]);
  const runningCount = tasks.filter((t) => t.status === 'running').length;

  return (
    <div className="studio-card p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="t-body font-semibold" style={{ color: 'var(--ink)' }}>宏观事项全景图（Global Task Map）</div>
          <div className="t-sm" style={{ color: 'var(--ink-3)' }}>点击任意节点高亮双向因果链路 · 触发源 → Task 事项 → 执行器与交付</div>
        </div>
        <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full studio-well t-sm t-num" style={{ color: 'var(--ink-2)' }}>
          {runningCount > 0 ? <DotMatrixLoader /> : <span className="w-2 h-2 rounded-full" style={{ background: 'var(--ok)' }} />}
          <span>{runningCount} 条活跃链路运行中</span>
        </span>
      </div>

      <div className="studio-well p-4 overflow-x-auto clean-scroll">
        <div className="min-w-[840px]">
          <div className="grid grid-cols-[202px_86px_248px_84px_212px] pb-2 px-4 t-sm font-medium" style={{ color: 'var(--ink-3)' }}>
            <span>来源与项目</span><span /><span>一等公民 Task</span><span /><span>执行器与交付</span>
          </div>
          <div className="relative w-[864px]" style={{ height }}>
            <svg viewBox={`0 0 864 ${height}`} className="absolute inset-0 w-full h-full pointer-events-none">
              {edges.map((e, idx) => {
                const a = pos[e.from];
                const b = pos[e.to];
                if (!a || !b) return null;
                const x1 = a.x + a.w;
                const y1 = a.cy;
                const x2 = b.x;
                const y2 = b.cy;
                const dx = (x2 - x1) * 0.52;
                const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                const isLit = litEdges.has(idx);
                return (
                  <g key={`${e.from}-${e.to}-${idx}`}>
                    <path d={d} fill="none" stroke={isLit ? 'var(--brand)' : 'var(--border-strong)'} strokeWidth={isLit ? 2 : 1.2} opacity={isLit ? 0.9 : 0.42} />
                    {isLit && e.active && <path d={d} fill="none" stroke="var(--brand)" strokeWidth={3} strokeLinecap="round" className="edge-flow" />}
                  </g>
                );
              })}
            </svg>

            {nodes.map((n) => {
              const p = pos[n.id]!;
              const isSel = n.id === activeSelId;
              const isLit = litNodes.has(n.id);
              const isWarn = n.status === 'waiting_approval' || n.status === 'waiting_continue' || n.status === 'clarifying';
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
                    boxShadow: isSel ? '0 0 0 2px var(--brand), 0 6px 18px rgba(30, 106, 241, 0.16)' : 'var(--shadow-btn-secondary)',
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
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <aside aria-live="polite" className="studio-well p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0 space-y-1 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2.5 py-0.5 rounded-full t-sm font-medium" style={{ background: 'var(--bg-surface)', color: 'var(--ink-2)' }}>{selNode.kind}</span>
            <span className="t-body font-semibold" style={{ color: 'var(--ink)' }}>{selNode.title}</span>
          </div>
          <div className="t-sm" style={{ color: 'var(--ink-2)' }}>{selNode.desc}</div>
        </div>
        {selNode.taskId && (
          <button
            type="button"
            onClick={() => {
              const target = tasks.find((t) => t.id === selNode.taskId);
              if (target) onOpenTask(target);
            }}
            className="px-4 py-2 btn-ink t-sm font-medium whitespace-nowrap shrink-0"
          >
            打开单事完整档案
          </button>
        )}
      </aside>
    </div>
  );
};
