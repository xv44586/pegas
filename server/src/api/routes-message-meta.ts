import { randomUUID } from 'node:crypto';
import { ReminderApprovalPrefix, ReminderScheduleKind, type WorkspaceMode } from '@pegas/contracts';
import { canNotifyTelegramTask, telegramAccountForMessage } from '../channels/telegram/account.js';
import { HttpError } from '../domain/errors.js';
import { assertTaskUnaccepted } from '../storage/repositories/task-delivery-acceptance.js';
import { buildWaitingQueue, formatWaitingQueueMarkdown, formatWaitingSchedules } from '../domain/waiting-queue.js';
import type { ServerDeps } from './server.js';

export async function executeMetaDecision(
  deps: ServerDeps,
  operation: string,
  taskId: string | null,
  targetProjectId: string | null,
  telegramMessageId?: string | null,
  schedulePage?: number,
): Promise<string | null> {
  const telegramAccount = () => {
    if (telegramMessageId === undefined) return undefined;
    return telegramAccountForMessage(deps.settings?.getTelegramStored(), telegramMessageId);
  };
  const canViewTask = (taskId: string) => !deps.ops || telegramMessageId === undefined
    || canNotifyTelegramTask(deps.ops, taskId, telegramAccount() ?? '');
  if (operation === 'list_active_tasks') {
    const tasks = deps.tasks.listActiveTasks().filter(task => canViewTask(task.id));
    return tasks.length === 0
      ? '当前没有活跃任务。'
      : `当前活跃任务（${tasks.length}）：\n${tasks.map((task) => `• ${task.title} — ${task.status}（${task.id}）`).join('\n')}`;
  }
  if (operation === 'list_waiting') {
    const queue = buildWaitingQueue({ tasks: deps.tasks, ops: deps.ops, alwaysOn: deps.alwaysOn, telegramAccount: telegramAccount(),
      telegramOwner: telegramMessageId?.split(':')[1],
      schedulePage: deps.config.piRpcBinary ? schedulePage ?? 1 : undefined });
    if (schedulePage) return formatWaitingSchedules(queue);
    const summary = formatWaitingQueueMarkdown(queue);
    return telegramMessageId !== undefined && queue.schedulePage && summary.length > 3900
      ? '完整待办请在桌面收件箱查看。\n\n' + formatWaitingSchedules(queue) : summary;
  }
  if (operation === 'stop_all') {
    if (deps.config?.piRpcBinary) return '请直接发送 /stop 或使用桌面急停快捷键。';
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
    if (deps.config?.piRpcBinary && taskId.startsWith(ReminderApprovalPrefix)) {
      if (!deps.ops) throw new HttpError(503, 'reminder_unavailable', '暂时无法取消提醒。');
      const account = telegramAccount();
      if (deps.ops.cancelSchedule(taskId, ReminderScheduleKind, account)) return '已取消提醒。';
      if (deps.ops.cancelSchedule(taskId, 'follow_up', account)) return '已取消后台跟进。';
      return '未找到待触发的安排。';
    }
    const task = deps.tasks.getTask(taskId);
    if (!task || !canViewTask(task.id)) return `找不到任务 ${taskId}。`;
    if (task.status === 'completed' || (['cancelled', 'failed'].includes(task.status) && !deps.runManager?.hasActiveHandle?.(task.id))) {
      return `任务「${task.title}」当前为 ${task.status}，无需停止。`;
    }
    if (!deps.runManager) throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
    if (task.status === 'waiting_continue') deps.ops?.expireBudgetContinuation(task.id);
    await deps.runManager.cancel(taskId);
    return `已停止任务「${task.title}」。`;
  }
  if (operation === 'reassign_project') {
    if (!taskId || !targetProjectId) return '移动任务需要明确的任务 ID 和项目 ID。';
    const task = deps.tasks.getTask(taskId);
    const targetProject = deps.projects.listActive().find((project) => project.id === targetProjectId);
    if (!task || !targetProject) return '任务或目标项目不存在。';
    if (deps.config?.piRpcBinary && task.status === 'clarifying') {
      throw new HttpError(409, 'clarification_reply_required', '请先处理该事项的澄清，再变更项目。');
    }
    if (deps.config?.piRpcBinary) assertTaskUnaccepted(task);
    const primary = targetProject.workspacePaths.find((w) => w.isPrimary) ?? targetProject.workspacePaths[0];
    const currentPath = task.workspaceMode.kind === 'git_worktree'
      ? task.workspaceMode.repoPath
      : task.workspaceMode.kind === 'directory' ? task.workspaceMode.targetPath : null;
    const nextWorkspaceMode: WorkspaceMode = primary
      ? (task.workspaceMode.kind === 'git_worktree'
        ? { kind: 'git_worktree', repoPath: primary.path, baseBranch: task.workspaceMode.baseBranch }
        : { kind: 'directory', targetPath: primary.path })
      : task.workspaceMode;
    const dirChanged = Boolean(primary && currentPath !== primary.path);
    const wasRunning = task.status === 'running';
    if (wasRunning && dirChanged && deps.runManager) {
      await deps.runManager.cancel(taskId);
    }
    if (deps.config?.piRpcBinary) assertTaskUnaccepted(deps.tasks.getTask(taskId));
    deps.tasks.updateTaskWorkspace(taskId, { projectId: targetProjectId, workspaceMode: nextWorkspaceMode });
    const eventId = `ev-${randomUUID().slice(0, 8)}`;
    deps.tasks.insertTimelineEvent({
      id: eventId, taskId, runId: null, sourceChannel: 'web', externalMessageId: null,
      kind: 'project_reassigned', content: `任务已移动至项目「${targetProject.name}」`,
      steerConsumedByRunId: null, metadata: { fromProjectId: task.projectId, toProjectId: targetProjectId, dirChanged },
      createdAt: new Date().toISOString(),
    });
    deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId });
    if (wasRunning && dirChanged && deps.runManager) {
      const newRunId = `run-${randomUUID().slice(0, 8)}`;
      deps.tasks.incrementReopened(taskId, newRunId);
      const updated = deps.tasks.getTask(taskId)!;
      deps.sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
      void deps.runManager.startRun(updated, newRunId);
      return `已将任务「${task.title}」移动到项目「${targetProject.name}」并在新工作区重启执行。`;
    }
    deps.sse.broadcast({ type: 'task_updated', taskId, status: deps.tasks.getTask(taskId)?.status ?? task.status });
    return `已将任务「${task.title}」移动到项目「${targetProject.name}」。`;
  }
  return '无法执行该任务管理操作。';
}
