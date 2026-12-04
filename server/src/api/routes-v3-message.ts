import type { Task } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import type { PureRouterService, RouterTrace } from '../domain/router-service.js';
import type { Stage0Result } from '../domain/router.js';
import { taskReadbackScope } from '../domain/task-transition.js';
import type { loadMessageRoutingSnapshot } from './routes-message-followups.js';
import type { ServerDeps } from './server.js';

type Snapshot = ReturnType<typeof loadMessageRoutingSnapshot>;
const clarification = '这条消息要继续哪个事项，还是新建一项？';
const useSnapshot = (snapshot: Snapshot, text: string, projectHint: string | null | undefined, names: string[]) => ({
  text, projects: snapshot.activeProjects, candidateTasks: snapshot.candidateTasks, taskSummaries: snapshot.taskSummaries,
  recentMessages: snapshot.recentMsgs.map((message) => message.split('\n[附件]')[0]!),
  projectHint, attachmentNames: names,
});

export function assertCurrentTarget(target: Task, expectedRunId: string | null | undefined): void {
  if (expectedRunId !== undefined && target.activeRunId !== expectedRunId) {
    throw new HttpError(409, 'route_target_changed', '这件事项已切换执行轮次。请看一下当前状态再发送。');
  }
}

export async function selectV3MessageRoute(params: {
  text: string; attachmentNames: string[]; hasImage?: boolean;
  getRouter: () => PureRouterService | null;
  loadSnapshot: () => Snapshot; stage0: (snapshot: Snapshot) => Stage0Result;
  deps: Pick<ServerDeps, 'tasks' | 'projects'>;
}) {
  const { text, attachmentNames, getRouter, loadSnapshot, stage0, deps } = params;
  const router = getRouter();
  const fallback: RouterTrace = { stage: 1, systemPrompt: '', userPrompt: '', rawResponse: '', decision: null, finalAction: 'needs_confirmation' };
  if (!router) return { kind: 'clarify' as const, clarification, trace: fallback };
  let snapshot = loadSnapshot();
  let projectHint: string | null = null;
  let explicitProject: string | null = null;
  try {
    const result = await router.enqueueV3(() => {
      snapshot = loadSnapshot();
      const route = stage0(snapshot);
      if (route.handled) throw new HttpError(409, 'route_target_changed', '事项的归属在发送时发生了变化。请确认目标后重新发送。');
      projectHint = route.matchedProjectId ?? null;
      explicitProject = route.explicitProjectId ?? null;
      return useSnapshot(snapshot, text, projectHint, attachmentNames);
    });
    const { decision, trace } = result;
    const readOnly = !attachmentNames.length && taskReadbackScope(text, snapshot.candidateTasks.map((task) => task.title));
    if (!decision || (params.hasImage && decision.action === 'chat') || (readOnly && decision.action !== 'continue_task')
      || (decision.action === 'create_task' && explicitProject && decision.projectId !== explicitProject)) {
      return { kind: 'clarify' as const, clarification, trace: { ...trace, finalAction: 'needs_confirmation' } };
    }
    if (decision.action === 'chat') return { kind: 'chat' as const, trace };
    if (decision.action === 'continue_task') {
      const routed = snapshot.candidateTasks.find((task) => task.id === decision.taskId);
      const target = routed && deps.tasks.getTask(routed.id);
      if (!target || target.projectId !== routed.projectId) throw new HttpError(409, 'route_target_changed', '事项的归属已变更。请确认新的投递目标。');
      if ((projectHint && target.projectId !== projectHint) || deps.tasks.hasOtherTaskWithTitle(target, projectHint)) {
        return { kind: 'clarify' as const, clarification, trace: { ...trace, finalAction: 'needs_confirmation' } };
      }
      assertCurrentTarget(target, routed.activeRunId);
      return { kind: 'continue' as const, trace, target };
    }
    const activeProject = !decision.projectId || deps.projects.listActive().some((project) => project.id === decision.projectId);
    if (!activeProject) throw new HttpError(409, 'route_target_changed', '项目已变更。请重新选择事项归属。');
    return { kind: 'create' as const, decision, trace, candidateTaskIds: new Set(snapshot.candidateTasks.map((task) => task.id)) };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return { kind: 'clarify' as const, clarification, trace: { ...fallback, parseError: 'Router request did not complete.' } };
  }
}

const taskStatus: Record<Task['status'], string> = {
  clarifying: '等待澄清', queued: '已排队', running: '执行中', waiting_approval: '等待审批',
  waiting_continue: '等待继续', completed: '已交付', failed: '执行失败', cancelled: '已取消',
};

export function readTaskResult(
  deps: Pick<ServerDeps, 'tasks'>, task: Task, scope: NonNullable<ReturnType<typeof taskReadbackScope>>,
): string {
  const run = task.activeRunId ? deps.tasks.getRun(task.activeRunId) : null;
  const currentRun = run?.taskId === task.id ? run : null;
  const latestProgress = deps.tasks.listAuditByTask(task.id, 20).find((row) => row.runId === task.activeRunId && row.entryType === 'progress_note');
  const label = task.mergedAt ? '已验收' : taskStatus[task.status];
  const headline = `「${task.title}」${label}。`;
  if (scope !== 'current') {
    const succeeded = deps.tasks.listRunsByTask(task.id).filter((item) => item.status === 'succeeded' && item.summary);
    const delivery = scope === 'previous_delivery'
      ? (succeeded.find((item) => item.id !== currentRun?.id) ?? (task.status === 'completed' ? succeeded[0] : undefined))
      : succeeded[0];
    return delivery ? `${headline}\n\n交付（${delivery.id}）\n${delivery.summary!.slice(0, 600)}` : `${headline}暂无对应的交付。`;
  }
  const context = currentRun?.summary || currentRun?.errorMessage || latestProgress?.summary;
  const previous = !context && deps.tasks.listRunsByTask(task.id).find((run) => run.status === 'succeeded' && run.summary);
  if (previous) return `${headline}\n\n上一轮交付（${previous.id}）\n${previous.summary?.slice(0, 600)}`;
  return context ? `${headline}\n\n${context.slice(0, 600)}` : headline;
}
