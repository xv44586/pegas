import type { Project, Task } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import type { RouterTrace, V3Classifier } from '../domain/router-service.js';
import type { Stage0Result } from '../domain/router.js';
import { taskReadbackScope, type TaskReadbackScope } from '../domain/task-transition.js';
import type { loadMessageRoutingSnapshot } from './routes-message-followups.js';
import type { ServerDeps } from './server.js';

type Snapshot = ReturnType<typeof loadMessageRoutingSnapshot>;
const clarification = '这条消息要继续哪个事项，还是新建一项？';
const clarifyRouting = (trace: RouterTrace, readbackScope?: TaskReadbackScope | null) => ({
  kind: 'clarify' as const, clarification: readbackScope ? '请选择要查询的已有事项。' : clarification,
  trace: { ...trace, finalAction: 'needs_confirmation' }, readbackScope: readbackScope ?? undefined,
});

export function isTaskTargetConflict(error: unknown): error is HttpError {
  return error instanceof HttpError && (error.code === 'task_target_ambiguous' || error.code === 'task_target_conflict');
}
function isGenericFollowUp(text: string, project: Project | undefined): boolean {
  const lower = text.toLowerCase();
  const label = project && [project.id, project.name.trim()].sort((a, b) => b.length - a.length)
    .map((alias) => '@' + alias.toLowerCase()).find((alias) => lower.includes(alias));
  const instruction = (label ? lower.replaceAll(label, '') : lower).replace(/[，、。！？；,!?;\s]/gu, '');
  return /^(?:(?:这轮|这次|先|暂时)?(?:不用|不要|别)(?:修改|改|动)(?:现有|原有)?(?:接口|实现|代码|需求))?(?:先|只|再|顺手|继续)?(?:补(?:上|充)?|加(?:上)?)(?:一些|一条|一个)?(?:单元|回归|集成|失败)?(?:测试(?:用例)?|用例)$/u.test(instruction)
    || /^(?:把)?(?:刚才|之前)?[这那](?:件事|项|个任务)(?:再)?(?:(?:继续|接着)(?:处理|做)?|处理)(?:一下|下)?$/u.test(instruction);
}

function explicitlyAddressedTask(snapshot: Snapshot): string | null {
  const previous = snapshot.priorEvents.findLast(({ kind }) => kind === 'user_message');
  const trace = previous?.metadata.routerTrace as RouterTrace | undefined;
  if (previous?.metadata.routedTo === 'routing_answer'
    || (trace?.stage === 0 && previous?.metadata.routedTo === 'continue_task')) return previous?.taskId ?? null;
  return null;
}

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
  classify?: V3Classifier;
  loadSnapshot: () => Snapshot; stage0: (snapshot: Snapshot) => Stage0Result;
  deps: Pick<ServerDeps, 'tasks' | 'projects'>;
}) {
  const { text, attachmentNames, classify, loadSnapshot, stage0, deps } = params;
  const fallback: RouterTrace = { stage: 1, systemPrompt: '', userPrompt: '', rawResponse: '', decision: null, finalAction: 'needs_confirmation' };
  let readbackScope: TaskReadbackScope | null = null;
  try {
    const snapshot = loadSnapshot();
    readbackScope = attachmentNames.length ? null : taskReadbackScope(text, snapshot.candidateTasks.map((task) => task.title));
    if (!classify) return clarifyRouting(fallback, readbackScope);
    const route = stage0(snapshot);
    if (route.handled) throw new HttpError(409, 'route_target_changed', '事项的归属在发送时发生了变化。请确认目标后重新发送。');
    const { matchedProjectId: projectHint = null, explicitProjectId: explicitProject } = route;
    const { decision, trace } = await classify(useSnapshot(snapshot, text, projectHint, attachmentNames));
    const namedTask = snapshot.candidateTasks.filter((task) =>
      (!projectHint || task.projectId === projectHint) && ['这件事', '那件事', '这个任务', '那个任务'].some((reference) =>
        text.includes(task.title + reference))).sort((a, b) => b.title.length - a.title.length)[0];
    const explicitlyNew = /^(?:请|帮我|麻烦你?)?\s*(?:新建|创建|另建|另开|再建)/u.test(text);
    if (!explicitlyNew && namedTask && deps.tasks.hasOtherTaskWithTitle(namedTask, projectHint)) {
      return clarifyRouting({ ...trace, overriddenBy: 'task_target_ambiguous' }, readbackScope);
    }
    const mentionedProject = snapshot.activeProjects.find(({ id }) => id === explicitProject);
    if (decision && isGenericFollowUp(text, mentionedProject)
      && snapshot.candidateTasks.filter((task) => !projectHint || task.projectId === projectHint).length > 1
      && (decision.action !== 'continue_task' || decision.taskId !== explicitlyAddressedTask(snapshot))) {
      return clarifyRouting({ ...trace, overriddenBy: 'unresolved_followup' }, readbackScope);
    }
    if (!decision || (params.hasImage && decision.action === 'chat') || (readbackScope && decision.action !== 'continue_task')
      || (decision.action === 'create_task' && explicitProject && decision.projectId && decision.projectId !== explicitProject)) {
      return clarifyRouting(trace, readbackScope);
    }
    if (decision.action === 'chat') return { kind: 'chat' as const, trace };
    if (decision.action === 'continue_task') {
      const routed = snapshot.candidateTasks.find((task) => task.id === decision.taskId);
      const target = routed && deps.tasks.getTask(routed.id);
      if (!target || target.projectId !== routed.projectId) throw new HttpError(409, 'route_target_changed', '事项的归属已变更。请确认新的投递目标。');
      if ((projectHint && target.projectId !== projectHint) || deps.tasks.hasOtherTaskWithTitle(target, projectHint)) {
        return clarifyRouting(trace, readbackScope);
      }
      if (readbackScope && !taskReadbackScope(text, [target.title])) {
        return clarifyRouting({ ...trace, overriddenBy: 'readback_target_conflict' }, readbackScope);
      }
      if (!readbackScope) assertCurrentTarget(target, routed.activeRunId);
      return { kind: 'continue' as const, trace, target, readbackScope: readbackScope ?? undefined };
    }
    const resolvedProjectId = decision.projectId ?? explicitProject ?? projectHint ?? null;
    const activeProject = !resolvedProjectId || deps.projects.listActive().some((project) => project.id === resolvedProjectId);
    if (!activeProject) throw new HttpError(409, 'route_target_changed', '项目已变更。请重新选择事项归属。');
    const resolvedDecision = resolvedProjectId === decision.projectId ? decision : { ...decision, projectId: resolvedProjectId };
    return { kind: 'create' as const, decision: resolvedDecision, trace, candidateTaskIds: new Set(snapshot.candidateTasks.map((task) => task.id)) };
  } catch (error) {
    if (isTaskTargetConflict(error)) return clarifyRouting({ ...fallback, stage: 0, overriddenBy: error.code }, readbackScope);
    if (error instanceof HttpError) throw error;
    return clarifyRouting({ ...fallback, parseError: 'Router request did not complete.' }, readbackScope);
  }
}

const taskStatus: Record<Task['status'], string> = {
  clarifying: '等待澄清', queued: '已排队', running: '执行中', waiting_approval: '等待审批',
  waiting_continue: '等待继续', completed: '已完成', failed: '执行失败', cancelled: '已中止',
};

export function readTaskResult(
  deps: Pick<ServerDeps, 'tasks'>, task: Task, scope: NonNullable<ReturnType<typeof taskReadbackScope>>,
): string {
  const run = task.activeRunId ? deps.tasks.getRun(task.activeRunId) : null;
  const currentRun = run?.taskId === task.id ? run : null;
  const latestProgress = deps.tasks.listAuditByTask(task.id, 20).find((row) => row.runId === task.activeRunId && row.entryType === 'progress_note');
  const label = task.status === 'failed' && task.activeRunId && task.interruptedRunId === task.activeRunId
    ? '已中止' : task.mergedAt ? '已验收' : taskStatus[task.status];
  const headline = `「${task.title}」${label}。`;
  if (scope === 'acceptance') {
    if (task.status === 'completed' && currentRun?.status === 'succeeded') {
      return `「${task.title}」${task.mergedAt ? '已验收' : '已完成'}。${currentRun.summary ? '\n\n' + currentRun.summary.slice(0, 600) : ''}`;
    }
    return `${headline}本轮尚无成功交付。`;
  }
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
