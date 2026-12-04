import { randomUUID } from 'node:crypto';
import type { BridgeHandbackInput, Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { ExecutorRegistry } from '../executor/registry.js';
import type { RunManager } from '../executor/run-manager.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { HttpError } from './errors.js';
import { runStage0Router } from './router.js';
import type { SettingsService } from './settings-service.js';

export interface HandbackResult {
  handedBack: boolean;
  fromTaskId: string;
  reason: string;
  route: 'task' | 'continue_task' | 'meta' | 'chat';
  newTask: Task | null;
  targetTaskId?: string | null;
  reply: string | null;
}

export interface HandbackServiceDeps {
  projects: ProjectRepository;
  tasks: TaskRepository;
  ops?: OpsRepository;
  settings?: SettingsService;
  executors?: ExecutorRegistry;
  runManager?: RunManager;
  sse: SseHub;
}

/**
 * Handles Worker-initiated handback (`POST /bridge/handback` or `POST /v1/tasks/:id/handback`):
 * When an active Worker determines a human follow-up falls outside its current Task scope,
 * it explicitly hands the message back with a reason for Pure Router re-evaluation.
 */
export async function executeWorkerHandback(
  deps: HandbackServiceDeps,
  input: BridgeHandbackInput,
  sourceRunId?: string,
): Promise<HandbackResult> {
  const now = new Date().toISOString();
  const sourceTask = deps.tasks.getTask(input.taskId);
  const fromWorker = sourceRunId !== undefined;
  if (fromWorker && (sourceTask?.activeRunId !== sourceRunId || sourceTask.status !== 'running')) {
    throw new HttpError(409, 'run_changed', 'Worker handback is bound to the current running task.');
  }
  const candidateRunId = sourceRunId ?? sourceTask?.activeRunId ?? null;
  const persistedRunId =
    sourceTask && candidateRunId && deps.tasks.listRunsByTask(sourceTask.id).some((r) => r.id === candidateRunId)
      ? candidateRunId
      : null;
  const timelineChannel = input.sourceChannel === 'telegram' ? ('telegram' as const) : ('web' as const);

  const handbackEvId = `ev-${randomUUID().slice(0, 8)}`;
  deps.tasks.insertTimelineEvent({
    id: handbackEvId,
    taskId: sourceTask ? sourceTask.id : null,
    runId: persistedRunId,
    sourceChannel: timelineChannel,
    externalMessageId: null,
    kind: 'assistant_reply',
    content: `↩ Worker 已退回追问给路由器重新评估（原因：${input.reason}）`,
    steerConsumedByRunId: null,
    metadata: { handback: true, fromTaskId: input.taskId, reason: input.reason, handedMessage: input.message },
    createdAt: now,
  });
  deps.sse.broadcast({ type: 'timeline_updated', eventId: handbackEvId, taskId: sourceTask?.id ?? null });

  if (persistedRunId && deps.ops) {
    deps.ops.appendAudit({
      taskId: sourceTask?.id ?? null,
      runId: persistedRunId,
      entryType: 'worker_handback',
      summary: `Handback to router: ${input.reason.slice(0, 200)}`,
      detail: { fromTaskId: input.taskId, reason: input.reason, message: input.message },
    });
  }

  // Re-evaluate via Stage 0 deterministic router (excluding sourceTask so it does not loop back)
  const activeProjects = deps.projects.listActive();
  const otherTasks = deps.tasks.listActiveTasks().filter((t) => t.id !== input.taskId);
  const stage0 = runStage0Router({ text: input.message }, activeProjects, otherTasks);

  const sourceProjectId = sourceTask?.projectId ?? null;
  const decision = stage0.decision;
  const targetTask = decision?.action === 'continue_task' ? otherTasks.find((task) => task.id === decision.taskId) : null;
  const targetProject = stage0.explicitProjectId ?? stage0.matchedProjectId;
  const requiresConfirmation = fromWorker && (
    decision?.action === 'manage_meta'
    || (decision?.action === 'continue_task' && (!sourceProjectId || targetTask?.projectId !== sourceProjectId))
    || (targetProject != null && targetProject !== sourceProjectId)
  );

  if (!requiresConfirmation && stage0.decision?.action === 'continue_task') {
    const targetId = stage0.decision.taskId;
    if (otherTasks.some((t) => t.id === targetId)) {
      await deps.runManager?.steer(targetId, stage0.decision.instruction);
      return {
        handedBack: true,
        fromTaskId: input.taskId,
        reason: input.reason,
        route: 'continue_task',
        newTask: null,
        targetTaskId: targetId,
        reply: `已将退回追问转发至任务 ${targetId}。`,
      };
    }
  }

  if (!requiresConfirmation && stage0.decision?.action === 'manage_meta') {
    if (stage0.decision.operation === 'cancel_task' && stage0.decision.taskId) {
      await deps.runManager?.cancel(stage0.decision.taskId);
    } else if (stage0.decision.operation === 'stop_all') {
      for (const active of deps.tasks.listActiveTasks()) {
        await deps.runManager?.cancel(active.id);
      }
    }
    return {
      handedBack: true,
      fromTaskId: input.taskId,
      reason: input.reason,
      route: 'meta',
      newTask: null,
      targetTaskId: stage0.decision.taskId,
      reply: `已执行控制指令：${stage0.decision.operation}`,
    };
  }

  const actionableRe = /(帮我|我想|我要|需要|增加|新增|添加|修改|修复|重构|优化|实现|支持|创建|删除|运行|执行|测试|排查|分析|脚本|写一个|\b(write|create|fix|refactor|build|run|test|deploy|script|update|add|delete|check|analyze|investigate|implement)\b)/i;
  const shouldCreateTask =
    Boolean(stage0.explicitProjectId) ||
    stage0.decision?.action === 'create_task' ||
    actionableRe.test(input.message);

  if (!requiresConfirmation && shouldCreateTask) {
    const newTaskId = `task-${randomUUID().slice(0, 8)}`;
    const newRunId = `run-${randomUUID().slice(0, 8)}`;
    const configuredExec = deps.settings?.getStored().defaultExecutor || 'builtin';
    const available = deps.executors?.listIds() ?? [];
    const execId = available.length === 0
      ? configuredExec
      : (available.includes(configuredExec) ? configuredExec : (available.includes('builtin') ? 'builtin' : available[0]!));
    const workerProfile =
      stage0.decision?.action === 'create_task'
        ? stage0.decision.workerProfile
        : stage0.matchedProjectId
          ? 'coding'
          : 'general';
    const newTask: Task = {
      id: newTaskId,
      projectId: fromWorker ? sourceProjectId : stage0.matchedProjectId ?? null,
      title: stage0.decision?.action === 'create_task' ? stage0.decision.title : input.message.slice(0, 60),
      intent: input.message,
      clarifiedGoal: `[Handback from ${input.taskId}: ${input.reason}]\n${input.message}`,
      workspaceMode: { kind: 'none' },
      workerProfile,
      executionMode: stage0.decision?.action === 'create_task' ? stage0.decision.executionMode : 'standard',
      executorId: execId,
      status: 'running',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: sourceTask ? [sourceTask.id] : [],
      activeRunId: newRunId,
      createdAt: now,
      updatedAt: now,
    };
    deps.tasks.insertTask(newTask);
    deps.sse.broadcast({ type: 'task_updated', taskId: newTaskId, status: 'running' });
    if (deps.runManager) {
      void deps.runManager.startRun(newTask, newRunId, undefined, undefined, 'human');
    }
    return { handedBack: true, fromTaskId: input.taskId, reason: input.reason, route: 'task', newTask, reply: null };
  }

  const reply = requiresConfirmation
    ? `任务 ${input.taskId} 退回了一条需要你确认的消息：「${input.message.slice(0, 80)}」。请在主对话确认后继续。`
    : `已收到来自原任务 (${input.taskId}) 退回的问题「${input.message.slice(0, 80)}」，已转回主对话处理。`;
  const replyEvId = `ev-${randomUUID().slice(0, 8)}`;
  deps.tasks.insertTimelineEvent({
    id: replyEvId,
    taskId: null,
    runId: null,
    sourceChannel: timelineChannel,
    externalMessageId: null,
    kind: 'assistant_reply',
    content: reply,
    steerConsumedByRunId: null,
    metadata: { handbackFromTaskId: input.taskId, reason: input.reason },
    createdAt: new Date().toISOString(),
  });
  deps.sse.broadcast({ type: 'timeline_updated', eventId: replyEvId, taskId: null });
  return { handedBack: true, fromTaskId: input.taskId, reason: input.reason, route: 'chat', newTask: null, reply };
}
