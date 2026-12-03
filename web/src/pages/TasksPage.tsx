import React, { useMemo, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { Map, List, ChevronRight, RotateCcw } from 'lucide-react';
import type { Project, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import { pegasApi } from '../api/client.js';
import { GlobalTaskMap } from '../components/studio/GlobalTaskMap.js';
import { formatElapsed, healthMeta, TaskStatusDot, taskStatusLabel } from '../components/studio/DotMatrixLoader.js';

export interface TasksPageProps {
  tasks: Task[];
  projects: Project[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  onOpenTask: (task: Task) => void;
  onRefresh: () => void;
}

type TaskFilter = 'all' | 'decide' | 'running' | 'review' | 'done';

export const TasksPage: React.FC<TasksPageProps> = ({
  tasks,
  projects,
  livenessByTask,
  onOpenTask,
  onRefresh,
}) => {
  const [viewMode, setViewMode] = useState<'map' | 'list'>('map');
  const [filter, setFilter] = useState<TaskFilter>('all');
  const reduceMotion = useReducedMotion();

  const projectName = (id: string | null) => projects.find((p) => p.id === id)?.name ?? '独立事项';

  const filtered = useMemo(() => {
    return tasks.filter((t) => {
      const snap = livenessByTask[t.id];
      if (filter === 'decide') return t.status === 'waiting_approval' || t.status === 'waiting_continue' || t.status === 'clarifying' || snap?.health === 'stalled';
      if (filter === 'running') return t.status === 'running' || t.status === 'queued';
      if (filter === 'review') return t.status === 'completed' && !t.mergedAt;
      if (filter === 'done') return (t.status === 'completed' && Boolean(t.mergedAt)) || t.status === 'cancelled' || t.status === 'failed';
      return true;
    });
  }, [tasks, filter, livenessByTask]);

  return (
    <div className="h-full overflow-y-auto clean-scroll px-4 sm:px-6 py-6">
      <div className="max-w-[960px] mx-auto space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="t-heading m-0" style={{ color: 'var(--ink)' }}>任务档案库</h1>
            <p className="t-sm m-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>
              所有委托事项按一等公民永久沉淀，支持全景因果图与完整历史回溯。
            </p>
          </div>

          {/* Segmented View Toggle: Task Map | List View */}
          <div className="inline-flex rounded-full p-1" style={{ background: 'var(--bg-soft)' }}>
            {([
              ['map', '事项图谱', Map],
              ['list', '列表视图', List],
            ] as const).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                onClick={() => setViewMode(id)}
                aria-pressed={viewMode === id}
                className="relative inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full t-sm tr-fast"
                style={{ color: viewMode === id ? 'var(--ink)' : 'var(--ink-2)', fontWeight: viewMode === id ? 500 : undefined }}
              >
                {viewMode === id && <motion.span layoutId={reduceMotion ? undefined : 'task-view-selection'} transition={{ type: 'spring', stiffness: 500, damping: 40 }} className="absolute inset-0 rounded-full" style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-btn-secondary)' }} />}
                <Icon size={14} strokeWidth={1.6} className="relative" />
                <span className="relative">{label}</span>
              </button>
            ))}
          </div>
        </div>

        {viewMode === 'map' ? (
          <GlobalTaskMap
            tasks={tasks}
            projects={projects}
            livenessByTask={livenessByTask}
            onOpenTask={onOpenTask}
          />
        ) : (
          <div className="space-y-4">
            <div className="inline-flex flex-wrap rounded-full p-1 gap-0.5" style={{ background: 'var(--bg-soft)' }}>
              {([
                ['all', `全部 (${tasks.length})`],
                ['decide', '待拍板'],
                ['running', '进行中'],
                ['review', '待验收'],
                ['done', '已完成'],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setFilter(id)}
                  aria-pressed={filter === id}
                  className="relative px-3.5 py-1 rounded-full t-sm t-num tr-fast"
                  style={{ color: filter === id ? 'var(--ink)' : 'var(--ink-2)', fontWeight: filter === id ? 500 : undefined }}
                >
                  {filter === id && <motion.span layoutId={reduceMotion ? undefined : 'task-filter-selection'} transition={{ type: 'spring', stiffness: 500, damping: 40 }} className="absolute inset-0 rounded-full" style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-btn-secondary)' }} />}
                  <span className="relative">{label}</span>
                </button>
              ))}
            </div>

            <div className="space-y-3">
              {filtered.length === 0 ? (
                <div className="studio-card py-14 text-center t-sm" style={{ color: 'var(--ink-3)' }}>
                  当前筛选条件下暂无事项
                </div>
              ) : (
                filtered.map((t) => {
                  const snap = livenessByTask[t.id];
                  const hm = healthMeta(snap?.health);
                  return (
                    <motion.div
                      key={t.id}
                      layout={!reduceMotion}
                      transition={{ type: 'spring', stiffness: 500, damping: 40 }}
                      className="studio-card p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenTask(t)}
                        className="min-w-0 flex items-start gap-3 flex-1 text-left"
                      >
                        <span className="mt-1.5">
                          <TaskStatusDot status={t.status} health={snap?.health} />
                        </span>
                        <div className="min-w-0 space-y-1">
                          <div className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>{t.title}</div>
                          <div className="t-sm truncate" style={{ color: 'var(--ink-2)' }}>
                            {snap?.currentPhase || t.clarifiedGoal || t.intent}
                          </div>
                          <div className="t-sm t-num flex flex-wrap items-center gap-2" style={{ color: 'var(--ink-3)' }}>
                            <span>{projectName(t.projectId)}</span>
                            <span>·</span>
                            <span className="t-mono">{t.executorId}</span>
                            <span>·</span>
                            <span>{taskStatusLabel(t.status)}</span>
                            {t.status === 'running' && snap && (
                              <>
                                <span>·</span>
                                <span style={{ color: hm.color }}>{hm.label} ({formatElapsed(snap.elapsedSec)})</span>
                              </>
                            )}
                          </div>
                        </div>
                      </button>

                      <div className="flex items-center gap-2 shrink-0">
                        {t.status !== 'running' && (
                          <button
                            type="button"
                            onClick={() => void pegasApi.reopenTask(t.id).then(onRefresh)}
                            className="px-3 py-1.5 btn-sec t-sm inline-flex items-center gap-1"
                          >
                            <RotateCcw size={13} strokeWidth={1.6} />
                            <span>重跑</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onOpenTask(t)}
                          className="px-3.5 py-1.5 btn-ink t-sm font-medium inline-flex items-center gap-1"
                        >
                          <span>完整档案</span>
                          <ChevronRight size={14} strokeWidth={1.6} />
                        </button>
                      </div>
                    </motion.div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
