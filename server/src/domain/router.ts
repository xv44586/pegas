import type { Project, RouterDecision, Task } from '@pegas/contracts';

export interface InboundMessage {
  text: string;
  explicitTaskId?: string | null;
  replyToTaskId?: string | null;
}

export interface Stage0Result {
  handled: boolean;
  decision?: RouterDecision;
  explicitProjectId?: string | null;
  matchedProjectId?: string | null;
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

  const directTaskId = input.explicitTaskId ?? input.replyToTaskId ?? null;
  if (directTaskId) {
    const target = activeTasks.find((t) => t.id === directTaskId);
    const subAction = target?.status === 'clarifying' ? 'answer_clarification' : 'steer_running';
    return {
      handled: true,
      decision: { action: 'continue_task', taskId: directTaskId, subAction, instruction: clean, confidence: 1 },
    };
  }

  const hashMatch = clean.match(/#([^\s]+)/);
  if (hashMatch?.[1]) {
    const kw = hashMatch[1];
    const matchedTask = activeTasks.find((t) => t.id === kw || t.title.includes(kw));
    if (matchedTask) {
      return {
        handled: true,
        decision: {
          action: 'continue_task',
          taskId: matchedTask.id,
          subAction: matchedTask.status === 'clarifying' ? 'answer_clarification' : 'steer_running',
          instruction: clean,
          confidence: 1,
        },
      };
    }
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
