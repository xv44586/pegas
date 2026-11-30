import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROUTER_CONFIDENCE_THRESHOLD, RouterDecisionSchema, type Project, type RouterDecision, type Task } from '@pegas/contracts';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { LlmClient } from './llm-client.js';
import { runStage0Router, type InboundMessage } from './router.js';

export const STATIC_ROUTER_PROMPT = [
  'You are Pegas Pure Router. NEVER write business answers or ask business clarification questions.',
  'Always read ## Active Projects, ## Recent Timeline, and ## Active Tasks to resolve project names (even without @) and follow-up references ("这个页面", "那个项目", "改一下", "it").',
  'CRITICAL ROUTING RULES:',
  '1. If the user mentions ANY registered project (even without @) AND describes a requirement, feature addition, modification, UI/data change, bugfix, or statistics adjustment (e.g. "我想增加...", "加上...", "改成...", "单独作为...", "合并统计", "优化..."), ALWAYS choose create_task with that projectId and workerProfile="coding".',
  '2. If the user attaches files or screenshots ([附件]) to inspect, modify, or implement something, ALWAYS choose create_task (Chat Worker cannot read files or edit code).',
  '3. Choose route_to_chat ONLY for pure conceptual Q&A, casual chat, or general explanations with NO requested action or project modification.',
  'Return strictly valid JSON matching RouterDecisionSchema:',
  '- route_to_chat: {"action":"route_to_chat","confidence":0.9}',
  '- create_task: {"action":"create_task","projectId":"<id or null>","title":"<short title>","clarifiedGoal":"<complete goal>","workerProfile":"coding|research|life_ops|general|lead","workspaceHint":{"kind":"none"},"confidence":0.9}',
  '- continue_task: {"action":"continue_task","taskId":"<id>","subAction":"steer_running|answer_clarification|reopen_delivery|spawn_followup","instruction":"<text>","confidence":0.9}',
  '- manage_meta: reassign project, cancel task, list active tasks, or stop all.',
].join('\n');

export interface RouterTrace {
  stage: 0 | 1 | 'manual' | 'heuristic';
  systemPrompt: string;
  userPrompt: string;
  rawResponse: string;
  decision: RouterDecision;
}

export type RouteOutcome =
  | { kind: 'decision'; decision: RouterDecision; stage: 0 | 1; trace: RouterTrace }
  | { kind: 'needs_confirmation'; prompt: string; candidateDecision: RouterDecision; trace: RouterTrace };

export class PureRouterService {
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly llm: LlmClient | null,
    private readonly ops: OpsRepository,
    private readonly memoryDir: string,
  ) {}

  // FIFO serial queue per user prevents duplicate tasks on rapid back-to-back messages
  enqueueRoute(
    input: InboundMessage,
    projects: Project[],
    activeTasks: Task[],
    recentMessages: string[],
  ): Promise<RouteOutcome> {
    const job = this.#queue.then(() => this.#routeInternal(input, projects, activeTasks, recentMessages));
    this.#queue = job.catch(() => undefined);
    return job;
  }

  async #routeInternal(
    input: InboundMessage,
    projects: Project[],
    activeTasks: Task[],
    recentMessages: string[],
  ): Promise<RouteOutcome> {
    const stage0 = runStage0Router(input, projects, activeTasks);
    if (stage0.handled && stage0.decision) {
      const trace: RouterTrace = {
        stage: 0,
        systemPrompt: 'Stage 0 deterministic command / #task / @project router',
        userPrompt: input.text,
        rawResponse: JSON.stringify(stage0.decision, null, 2),
        decision: stage0.decision,
      };
      return { kind: 'decision', decision: stage0.decision, stage: 0, trace };
    }

    if (!this.llm) {
      const decision: RouterDecision = {
        action: 'create_task',
        projectId: stage0.explicitProjectId ?? null,
        title: input.text.trim().slice(0, 60) || 'New Task',
        needsClarification: false,
        clarificationQuestions: [],
        clarifiedGoal: null,
        workspaceHint: { kind: 'none' },
        workerProfile: 'general',
        executionMode: 'standard',
        preferredCore: 'auto',
        suggestedSkills: [],
        upstreamTaskIds: [],
        confidence: 0.8,
      };
      return {
        kind: 'decision',
        stage: 0,
        decision,
        trace: {
          stage: 0,
          systemPrompt: 'No LLM configured — fallback to create_task',
          userPrompt: input.text,
          rawResponse: JSON.stringify(decision, null, 2),
          decision,
        },
      };
    }

    // KV-cache friendly slot order: static -> manual.md -> pinned.md -> projects -> active tasks -> recent -> inbound
    const manual = readFileTrimmed(join(this.memoryDir, 'manual.md'), 1800);
    const pinned = readFileTrimmed(join(this.memoryDir, 'pinned.md'), 1500);
    const projSlot = projects.map((p) => `- ${p.id}: ${p.name} (${p.description.slice(0, 60)})`).join('\n');
    const taskSlot = activeTasks.slice(0, 12).map((t) => `- ${t.id} [${t.status}] (${t.projectId ?? 'none'}): ${t.title}`).join('\n');
    const recentSlot = recentMessages.slice(-10).map((m) => `- ${m.slice(0, 260)}`).join('\n');

    const userContext = [
      manual ? `## User Manual Rules\n${manual}` : '',
      pinned ? `## User Pinned Memory\n${pinned}` : '',
      `## Active Projects\n${projSlot || '(none)'}`,
      `## Active Tasks\n${taskSlot || '(none)'}`,
      `## Recent Timeline\n${recentSlot || '(none)'}`,
      `## Inbound Message (${new Date().toISOString().slice(0, 16)})${stage0.matchedProjectId ? ` [matchedProject=${stage0.matchedProjectId}]` : ''}\n${input.text.slice(0, 900)}`,
    ].filter(Boolean).join('\n\n');

    const completion = await this.llm.completeJson([
      { role: 'system', content: STATIC_ROUTER_PROMPT },
      { role: 'user', content: userContext },
    ]);

    const parsed = RouterDecisionSchema.safeParse(safeJson(completion.content));
    const decision: RouterDecision = parsed.success
      ? parsed.data
      : { action: 'route_to_chat', confidence: 0.5 };

    const trace: RouterTrace = {
      stage: 1,
      systemPrompt: STATIC_ROUTER_PROMPT,
      userPrompt: userContext,
      rawResponse: completion.content,
      decision,
    };

    const validProjectId = decision.action === 'create_task' && decision.projectId && projects.some((p) => p.id === decision.projectId)
      ? decision.projectId
      : null;
    const validTaskId = decision.action === 'continue_task' && activeTasks.some((t) => t.id === decision.taskId)
      ? decision.taskId
      : null;

    this.ops.recordUsage({
      source: 'router',
      projectId: validProjectId,
      taskId: validTaskId,
      runId: null,
      executorId: null,
      provider: completion.provider,
      model: completion.model,
      inputTokens: completion.inputTokens,
      outputTokens: completion.outputTokens,
      cacheReadTokens: completion.cacheReadTokens,
      cacheWriteTokens: 0,
      estimatedCostUsd: completion.estimatedCostUsd,
    });

    if (
      (decision.action === 'continue_task' || (decision.action === 'create_task' && decision.projectId !== null)) &&
      decision.confidence < ROUTER_CONFIDENCE_THRESHOLD
    ) {
      return {
        kind: 'needs_confirmation',
        prompt: `归属置信度较低 (${Math.round(decision.confidence * 100)}%)：你是想继续现有任务，还是另起一个新任务？`,
        candidateDecision: decision,
        trace,
      };
    }

    return { kind: 'decision', decision, stage: 1, trace };
  }
}

function readFileTrimmed(path: string, maxChars: number): string {
  if (!existsSync(path)) return '';
  return readFileSync(path, 'utf-8').trim().slice(0, maxChars);
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
