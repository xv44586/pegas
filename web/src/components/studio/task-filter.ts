import type { Task, TaskLivenessSnapshot } from '@pegas/contracts';

export type TaskFilter = 'all' | 'decide' | 'running' | 'review' | 'done' | 'archived';

export interface RailTaskGroups {
  decide: Task[];
  running: Task[];
  today: Task[];
  yesterday: Task[];
  last7Days: Task[];
}

export function isTaskStalled(task: Task, snap?: TaskLivenessSnapshot): boolean {
  return (task.status === 'running' || task.status === 'queued') && snap?.health === 'stalled';
}

export function isTaskNeedsDecision(task: Task, snap?: TaskLivenessSnapshot): boolean {
  return (
    task.status === 'waiting_approval'
    || task.status === 'waiting_continue'
    || task.status === 'clarifying'
    || task.status === 'failed'
    || isTaskStalled(task, snap)
  );
}

/**
 * V6.0 "待我拍板 · 等你决定" bucket:
 * ball is in the user's court — approvals, clarifications, budget pauses,
 * stalled tasks, or completed tasks awaiting user acceptance (`!mergedAt`).
 */
export function isTaskAwaitingUser(task: Task, snap?: TaskLivenessSnapshot): boolean {
  return (
    task.status === 'waiting_approval'
    || task.status === 'waiting_continue'
    || task.status === 'clarifying'
    || isTaskReadyForReview(task)
    || isTaskStalled(task, snap)
  );
}

export function isTaskRunning(task: Task, snap?: TaskLivenessSnapshot): boolean {
  return (task.status === 'running' || task.status === 'queued') && !isTaskStalled(task, snap);
}

export function isTaskReadyForReview(task: Task): boolean {
  return task.status === 'completed' && !task.mergedAt;
}

export function isTaskDone(task: Task): boolean {
  return (task.status === 'completed' && Boolean(task.mergedAt)) || task.status === 'cancelled';
}

function taskTimestamp(task: Task): number {
  const ts = Date.parse(task.updatedAt || task.createdAt);
  return Number.isFinite(ts) ? ts : 0;
}

function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * V6.0 left-rail task grouping covering all 8 Task.status values + mergedAt:
 * - decide: waiting_approval, clarifying, waiting_continue, completed && !mergedAt, stalled
 * - running: running, queued
 * - today / yesterday / last7Days: completed && mergedAt, cancelled, failed (reverse-chronological)
 * Older history (>7d) stays searchable via Cmd+K without cluttering the rail.
 */
export function groupTasksForRail(
  tasks: Task[],
  livenessByTask: Record<string, TaskLivenessSnapshot>,
  now = new Date(),
): RailTaskGroups {
  const groups: RailTaskGroups = {
    decide: [],
    running: [],
    today: [],
    yesterday: [],
    last7Days: [],
  };
  const todayStart = startOfLocalDay(now);
  const yesterdayStart = todayStart - 86_400_000;
  const sevenDaysStart = todayStart - 7 * 86_400_000;

  const sorted = [...tasks].sort((a, b) => taskTimestamp(b) - taskTimestamp(a));
  for (const t of sorted) {
    const snap = livenessByTask[t.id];
    if (isTaskAwaitingUser(t, snap)) {
      groups.decide.push(t);
    } else if (isTaskRunning(t, snap)) {
      groups.running.push(t);
    } else {
      const ts = taskTimestamp(t);
      if (ts >= todayStart) groups.today.push(t);
      else if (ts >= yesterdayStart) groups.yesterday.push(t);
      else if (ts >= sevenDaysStart) groups.last7Days.push(t);
    }
  }
  return groups;
}

export function filterTasksByTab(
  tasks: Task[],
  filter: TaskFilter,
  livenessByTask: Record<string, TaskLivenessSnapshot>,
  archivedTaskIds: Set<string>,
): Task[] {
  return tasks.filter((t) => {
    const snap = livenessByTask[t.id];
    if (filter === 'decide') return isTaskNeedsDecision(t, snap);
    if (filter === 'running') return isTaskRunning(t, snap);
    if (filter === 'review') return isTaskReadyForReview(t);
    if (filter === 'done') return isTaskDone(t);
    if (filter === 'archived') return archivedTaskIds.has(t.id);
    return true;
  });
}

export function countTasksByTab(
  tasks: Task[],
  livenessByTask: Record<string, TaskLivenessSnapshot>,
  archivedTaskIds: Set<string>,
): Record<TaskFilter, number> {
  const counts: Record<TaskFilter, number> = {
    all: tasks.length,
    decide: 0,
    running: 0,
    review: 0,
    done: 0,
    archived: 0,
  };
  for (const t of tasks) {
    const snap = livenessByTask[t.id];
    if (isTaskNeedsDecision(t, snap)) counts.decide += 1;
    if (isTaskRunning(t, snap)) counts.running += 1;
    if (isTaskReadyForReview(t)) counts.review += 1;
    if (isTaskDone(t)) counts.done += 1;
    if (archivedTaskIds.has(t.id)) counts.archived += 1;
  }
  return counts;
}
