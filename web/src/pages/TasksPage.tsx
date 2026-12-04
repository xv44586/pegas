import React, { useMemo, useState } from 'react';
import { Archive, ArchiveRestore, ChevronRight, List, Loader2, Map, RotateCcw } from 'lucide-react';
import type { Project, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import { pegasApi } from '../api/client.js';
import { GlobalTaskMap } from '../components/studio/GlobalTaskMap.js';
import { formatElapsed, healthMeta, TaskStatusDot, taskStatusLabel } from '../components/studio/DotMatrixLoader.js';
import { countTasksByTab, filterTasksByTab, type TaskFilter } from '../components/studio/task-filter.js';

export interface TasksPageProps {
  tasks: Task[];
  projects: Project[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  archivedTaskIds?: Set<string>;
  onToggleArchive?: (taskId: string) => void;
  onOpenTask: (task: Task) => void;
  onRefresh: () => void;
}

const EMPTY_SET = new Set<string>();

export const TasksPage: React.FC<TasksPageProps> = ({
  tasks,
  projects,
  livenessByTask,
  archivedTaskIds = EMPTY_SET,
  onToggleArchive,
  onOpenTask,
  onRefresh,
}) => {
  const [viewMode, setViewMode] = useState<'map' | 'list'>('list');
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [reopeningId, setReopeningId] = useState<string | null>(null);
  const [reopenError, setReopenError] = useState<string | null>(null);

  const projectName = (id: string | null) => projects.find((p) => p.id === id)?.name ?? '独立事项';

  const counts = useMemo(
    () => countTasksByTab(tasks, livenessByTask, archivedTaskIds),
    [tasks, livenessByTask, archivedTaskIds],
  );

  const filtered = useMemo(
    () => filterTasksByTab(tasks, filter, livenessByTask, archivedTaskIds),
    [tasks, filter, livenessByTask, archivedTaskIds],
  );

  const handleReopen = async (task: Task) => {
    if (reopeningId) return;
    setReopeningId(task.id);
    setReopenError(null);
    try {
      const expectedFailedRunId = task.status === 'failed' ? (task.activeRunId ?? '') : undefined;
      await pegasApi.reopenTask(task.id, undefined, undefined, expectedFailedRunId);
      onRefresh();
    } catch (err) {
      setReopenError(err instanceof Error ? err.message : '重跑请求失败，请稍后重试。');
      onRefresh();
    } finally {
      setReopeningId(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto clean-scroll px-4 sm:px-6 py-6">
      <div className="max-w-[960px] mx-auto space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="t-heading m-0" style={{ color: 'var(--ink)' }}>任务档案库</h1>
            <p className="t-sm m-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>
              所有委托事项按一等公民永久沉淀，支持全景因果图与单列聚焦回溯。
            </p>
          </div>

          {/* Segmented View Toggle: List View | Task Map */}
          <div className="inline-flex rounded-full p-1" style={{ background: 'var(--bg-soft)' }}>
            {([
              ['list', '列表视图', List],
              ['map', '事项图谱', Map],
            ] as const).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                onClick={() => setViewMode(id)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full t-sm tr-fast"
                style={
                  viewMode === id
                    ? { background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 500, boxShadow: 'var(--shadow-btn-secondary)' }
                    : { color: 'var(--ink-2)' }
                }
              >
                <Icon size={14} strokeWidth={1.6} />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </div>

        {reopenError && (
          <div
            className="rounded-[12px] border px-3.5 py-2 t-sm"
            style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger-line)', color: 'var(--danger)' }}
          >
            {reopenError}
          </div>
        )}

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
                ['all', `全部 (${counts.all})`],
                ['decide', `待拍板/需介入 (${counts.decide})`],
                ['running', `进行中 (${counts.running})`],
                ['review', `已交付待继续 (${counts.review})`],
                ['done', `已完结 (${counts.done})`],
                ['archived', `已归档 (${counts.archived})`],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setFilter(id)}
                  className="px-3.5 py-1 rounded-full t-sm t-num tr-fast"
                  style={
                    filter === id
                      ? { background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 500, boxShadow: 'var(--shadow-btn-secondary)' }
                      : { color: 'var(--ink-2)' }
                  }
                >
                  {label}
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
                  const isArchived = archivedTaskIds.has(t.id);
                  const canReopen =
                    t.status !== 'running'
                    && t.status !== 'queued'
                    && t.status !== 'waiting_approval'
                    && t.status !== 'waiting_continue';
                  return (
                    <div
                      key={t.id}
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
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>{t.title}</span>
                            {isArchived && (
                              <span
                                className="px-1.5 py-0.5 rounded t-xs shrink-0"
                                style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}
                              >
                                已归档
                              </span>
                            )}
                          </div>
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
                        {onToggleArchive && (
                          <button
                            type="button"
                            onClick={() => onToggleArchive(t.id)}
                            title={isArchived ? '恢复到主输入框上方活跃栏' : '归档：仅从活跃栏收起，不影响执行与待拍板'}
                            className="px-2.5 py-1.5 btn-sec t-sm inline-flex items-center gap-1"
                          >
                            {isArchived ? <ArchiveRestore size={13} strokeWidth={1.6} /> : <Archive size={13} strokeWidth={1.6} />}
                            <span>{isArchived ? '恢复' : '归档'}</span>
                          </button>
                        )}
                        {canReopen && (
                          <button
                            type="button"
                            disabled={reopeningId !== null}
                            onClick={() => void handleReopen(t)}
                            className="px-3 py-1.5 btn-sec t-sm inline-flex items-center gap-1 disabled:opacity-50"
                          >
                            {reopeningId === t.id ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} strokeWidth={1.6} />}
                            <span>重跑</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onOpenTask(t)}
                          className="px-3.5 py-1.5 btn-ink t-sm font-medium inline-flex items-center gap-1"
                        >
                          <span>进入聚焦</span>
                          <ChevronRight size={14} strokeWidth={1.6} />
                        </button>
                      </div>
                    </div>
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
