import { HttpError } from '../domain/errors.js';
import type { ServerDeps } from './server.js';

export async function executeMetaDecision(
  deps: ServerDeps,
  operation: string,
  taskId: string | null,
  targetProjectId: string | null,
): Promise<string | null> {
  if (operation === 'list_active_tasks') {
    const tasks = deps.tasks.listActiveTasks();
    return tasks.length === 0
      ? '当前没有活跃任务。'
      : `当前活跃任务（${tasks.length}）：\n${tasks.map((task) => `• ${task.title} — ${task.status}（${task.id}）`).join('\n')}`;
  }
  if (operation === 'stop_all') {
    const tasks = deps.tasks.listActiveTasks();
    if (tasks.length > 0 && !deps.runManager) throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
    for (const task of tasks) {
      if (task.status === 'waiting_continue') deps.ops?.expireBudgetContinuation(task.id);
      await deps.runManager!.cancel(task.id);
    }
    return tasks.length === 0 ? '当前没有需要停止的任务。' : `已停止 ${tasks.length} 个活跃任务。`;
  }
  if (operation === 'cancel_task') {
    if (!taskId) return '请提供要停止的任务 ID。';
    const task = deps.tasks.getTask(taskId);
    if (!task) return `找不到任务 ${taskId}。`;
    if (['completed', 'cancelled', 'failed'].includes(task.status)) return `任务「${task.title}」当前为 ${task.status}，无需停止。`;
    if (!deps.runManager) throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
    if (task.status === 'waiting_continue') deps.ops?.expireBudgetContinuation(task.id);
    await deps.runManager.cancel(taskId);
    return `已停止任务「${task.title}」。`;
  }
  if (operation === 'reassign_project') {
    if (!taskId || !targetProjectId) return '移动任务需要明确的任务 ID 和项目 ID。';
    const task = deps.tasks.getTask(taskId);
    if (!task || !deps.projects.listActive().some((project) => project.id === targetProjectId)) return '任务或目标项目不存在。';
    deps.tasks.updateTaskWorkspace(taskId, { projectId: targetProjectId });
    return `已将任务「${task.title}」移动到项目。`;
  }
  return '无法执行该任务管理操作。';
}
