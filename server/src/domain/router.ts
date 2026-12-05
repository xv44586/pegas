import { Stage0CommandSchema, type Project, type RouterDecision, type Stage0Command, type Task } from '@pegas/contracts';
import { HttpError } from './errors.js';

export interface InboundMessage {
  text: string;
  explicitTaskId?: string | null;
  replyToTaskId?: string | null;
  taskReferenceText?: string;
}

export interface Stage0Result {
  handled: boolean;
  decision?: RouterDecision;
  explicitProjectId?: string | null;
  matchedProjectId?: string | null;
}

const taskReference = /(^|[\s(（【「])#([^\s#，。！？、；：,.!?;:()\[\]（）【】「」<>]+)/gu;

export function taskReferencesInText(text: string): string[] {
  return [...new Set(Array.from(
    text.matchAll(taskReference),
    (match) => match[2]!,
  ))];
}

export function stripTaskReferences(text: string): string {
  return text.replace(taskReference, '$1');
}

export function resolveTaskTarget(input: InboundMessage, tasks: Task[]): Task | undefined {
  const targetIds = new Set([input.explicitTaskId, input.replyToTaskId].filter((id): id is string => Boolean(id)));
  for (const reference of taskReferencesInText(input.taskReferenceText ?? input.text)) {
    const exact = tasks.find((task) => task.id === reference);
    if (exact) {
      targetIds.add(exact.id);
      continue;
    }
    if (reference.startsWith('task-')) {
      throw new HttpError(409, 'task_target_missing', '找不到指定的事项。请从事项列表重新选择。');
    }
    const matches = tasks.filter((task) => task.title.includes(reference));
    if (matches.length > 1) {
      throw new HttpError(409, 'task_target_ambiguous', '有多个事项匹配这个标题。请打开要继续的事项或使用它的 ID。');
    }
    if (matches[0]) targetIds.add(matches[0].id);
  }
  if (targetIds.size === 0) return undefined;
  if (targetIds.size > 1) {
    throw new HttpError(409, 'task_target_conflict', '聚焦、回复或消息中指定了不同事项。请确认要继续哪一项。');
  }
  const [targetId] = targetIds;
  const target = tasks.find((task) => task.id === targetId);
  if (!target) {
    throw new HttpError(409, 'task_target_missing', '找不到指定的事项。请从事项列表重新选择。');
  }
  return target;
}

export function matchMentionedProject(text: string, projects: Project[]): Project | null {
  const lower = text.toLowerCase();
  const sorted = [...projects].sort((a, b) => Math.max(b.name.length, b.id.length) - Math.max(a.name.length, a.id.length));
  for (const proj of sorted) {
    const name = proj.name.trim().toLowerCase();
    const id = proj.id.trim().toLowerCase();
    if (name.length >= 2 && lower.includes(name)) return proj;
    if (id.length >= 2 && lower.includes(id)) return proj;
  }
  return null;
}

export function runStage0Router(
  input: InboundMessage,
  projects: Project[],
  activeTasks: Task[],
): Stage0Result {
  const clean = input.text.trim();

  if (clean === '/tasks') {
    return {
      handled: true,
      decision: { action: 'manage_meta', operation: 'list_active_tasks', taskId: null, targetProjectId: null, confidence: 1 },
    };
  }
  if (clean === '/waiting') {
    return {
      handled: true,
      decision: { action: 'manage_meta', operation: 'list_waiting', taskId: null, targetProjectId: null, confidence: 1 },
    };
  }
  if (clean === '/stop') {
    return {
      handled: true,
      decision: { action: 'manage_meta', operation: 'stop_all', taskId: null, targetProjectId: null, confidence: 1 },
    };
  }
  if (clean.startsWith('/team ')) {
    const goal = clean.slice(6).trim();
    if (goal) {
      return {
        handled: true,
        decision: {
          action: 'create_task',
          needsClarification: false,
          clarificationQuestions: [],
          projectId: null,
          title: goal.slice(0, 80),
          clarifiedGoal: goal,
          workspaceHint: { kind: 'none' },
          workerProfile: 'coding',
          executionMode: 'team',
          preferredCore: 'auto',
          suggestedSkills: [],
          upstreamTaskIds: [],
          confidence: 1,
        },
      };
    }
  }

  const target = resolveTaskTarget(input, activeTasks);
  if (target) {
    const subAction = target.status === 'clarifying' ? 'answer_clarification' : 'steer_running';
    return {
      handled: true,
      decision: { action: 'continue_task', taskId: target.id, subAction, instruction: clean, confidence: 1 },
    };
  }

  let explicitProjectId: string | null = null;
  const atMatch = clean.match(/@([^\s]+)/);
  if (atMatch?.[1]) {
    const pkw = atMatch[1].toLowerCase();
    const matchedProject = projects.find((p) => p.id.toLowerCase() === pkw || p.name.toLowerCase().includes(pkw));
    if (matchedProject) explicitProjectId = matchedProject.id;
  }

  const matchedProjectId = explicitProjectId ?? matchMentionedProject(clean, projects)?.id ?? null;

  return { handled: false, explicitProjectId, matchedProjectId };
}

export function parseStage0Command(text: string): Stage0Command | undefined {
  const clean = text.trim();
  if (clean === '/tasks') return Stage0CommandSchema.parse({ command: 'list_tasks' });
  const waiting = /^\/waiting(?:\s+([1-9][0-9]{0,5}))?$/.exec(clean);
  if (waiting) return Stage0CommandSchema.parse({ command: 'list_waiting', schedulePage: waiting[1] ? Number(waiting[1]) : undefined });
  if (clean === '/stop') return Stage0CommandSchema.parse({ command: 'stop_all' });
  const cancel = /^\/cancel\s+(\S+)$/.exec(clean);
  return cancel?.[1] ? Stage0CommandSchema.parse({ command: 'cancel_task', taskId: cancel[1] }) : undefined;
}

export function runV3Stage0Router(input: InboundMessage, projects: Project[], tasks: Task[]): Stage0Result {
  const target = resolveTaskTarget(input, tasks);
  if (target) return {
    handled: true,
    decision: { action: 'continue_task', taskId: target.id, subAction: 'steer_running', instruction: input.text, confidence: 1 },
  };
  const aliases = projects.flatMap((project) => [project.id, project.name].map((alias) => ({
    id: project.id, name: alias.trim().toLowerCase(),
  }))).filter((alias) => alias.name).sort((a, b) => b.name.length - a.name.length);
  const text = input.text.toLowerCase();
  const mentioned = new Set<string>();
  for (const position of text.matchAll(/(?:^|[\s(（【「])@/gu)) {
    const suffix = text.slice(position.index + position[0].length);
    const match = aliases.find((alias) => suffix.startsWith(alias.name));
    if (match) {
      for (const alias of aliases.filter((entry) => entry.name === match.name)) mentioned.add(alias.id);
    }
  }
  if (mentioned.size > 1) throw new HttpError(409, 'project_target_ambiguous', '提到了多个项目。请确认这条消息属于哪个项目。');
  const [projectId] = mentioned;
  if (projectId) return { handled: false, explicitProjectId: projectId, matchedProjectId: projectId };
  const matches = projects.filter((project) => matchMentionedProject(input.text, [project]));
  return { handled: false, matchedProjectId: matches.length === 1 ? matches[0]!.id : null };
}
