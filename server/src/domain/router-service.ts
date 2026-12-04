import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROUTER_CONFIDENCE_THRESHOLD, RouterDecisionSchema, type Project, type RouterDecision, type RouterDecisionV3, type Stage0Command, type Task } from '@pegas/contracts';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { LlmClient } from './llm-client.js';
import type { ChatCompletionMessage } from './llm-client.js';
import { runStage0Router, type InboundMessage, type Stage0Result } from './router.js';
import { classifyV3Message, type RoutingResult } from './router-v3.js';

export type V3Classifier = (input: Parameters<typeof classifyV3Message>[0]) => Promise<RoutingResult>;

export const STATIC_ROUTER_PROMPT = [
  'You are Pegas Pure Router. NEVER write business answers or ask business clarification questions.',
  'Always read ## Active Projects, ## Active & Recent Tasks, and ## Recent Timeline to resolve project names (even without @) and follow-up references ("它", "这个", "那个位置", "改一下", "继续", "moved it to ...").',
  'CRITICAL ROUTING RULES (check in priority order):',
  '1. FOLLOW-UP / SUPPLEMENT TO EXISTING TASK -> ALWAYS choose continue_task:',
  '   If the user is replying to, supplementing, correcting, answering a question from, or giving a new path/info/detail for ANY task in ## Active & Recent Tasks (whether running, clarifying, waiting_approval, or recently completed/failed/cancelled — especially if the previous delivery asked a question, reported a sandbox/path blocker, or left the goal unfinished), ALWAYS choose continue_task with that exact taskId:',
  '   - subAction="steer_running" if the task is currently running and the user is correcting direction, fixing a wrong path, or clarifying the current step mid-flight;',
  '   - subAction="append_running" if the task is currently running and the user is adding a next-step follow-up to run AFTER the current round finishes (e.g. "把 P1/P2 漏洞补上再做一次 review", "跑完后顺手提交");',
  '   - subAction="supersede_and_rerun" if the task is currently running and the user explicitly wants to abort the current approach and restart with a new goal;',
  '   - subAction="answer_clarification" if the task is clarifying;',
  '   - subAction="reopen_unmerged" if the task is completed (unmerged), failed, or cancelled and needs to continue/retry with the new info;',
  '   - subAction="spawn_followup_task" if the user asks to implement a remaining gap / next-step requirement mentioned in a recent delivery (e.g. "把这个需求加一下", "把这部分补上/打通"), or starts a new downstream step after a completed/merged task.',
  '   NEVER route a task follow-up or path correction to route_to_chat, and NEVER create an unrelated orphan create_task without linking upstreamTaskIds and writing a complete self-contained clarifiedGoal!',
  '2. NEW ACTIONABLE REQUEST -> choose create_task:',
  '   If the user starts a brand-new requirement, feature, UI/data change, bugfix, file/code inspection, or attaches files ([附件]) to inspect/modify, choose create_task with matched projectId (if any) and appropriate workerProfile (e.g. "coding").',
  '3. PURE CHAT -> choose route_to_chat ONLY for standalone conceptual Q&A, casual chat, or explanations with NO requested action and NO reference to an unfinished/recent task.',
  '4. DIRECT REPLY -> choose direct_reply only for greetings or simple Pegas capability/command questions; never use it for business advice or code/project work.',
  'Return strictly valid raw JSON (no markdown fences) matching RouterDecisionSchema:',
  '- route_to_chat: {"action":"route_to_chat","confidence":0.9}',
  '- direct_reply: {"action":"direct_reply","reply":"<short greeting or capability answer>","confidence":0.9}',
  '- create_task: {"action":"create_task","projectId":"<id or null>","title":"<short title <=80 chars>","clarifiedGoal":"<complete goal>","workerProfile":"coding|research|life_ops|general|lead","workspaceHint":{"kind":"none"},"confidence":0.9}',
  '- continue_task: {"action":"continue_task","taskId":"<exact id from Active & Recent Tasks>","subAction":"steer_running|append_running|answer_clarification|reopen_unmerged|follow_up_completed|supersede_and_rerun|spawn_followup_task","instruction":"<user follow-up instruction>","confidence":0.9}',
  '- manage_meta: {"action":"manage_meta","operation":"reassign_project|cancel_task|list_active_tasks|stop_all","taskId":"<id or null>","targetProjectId":"<projectId or null>","confidence":0.9}',
].join('\n');

export interface RouterTrace<Decision = RouterDecision | RouterDecisionV3 | Stage0Command | null> {
  stage: 0 | 1 | 'manual' | 'heuristic';
  systemPrompt: string;
  userPrompt: string;
  rawResponse: string;
  decision: Decision;
  finalAction?: string;
  overriddenBy?: string;
  parseError?: string;
  model?: string;
  latencyMs?: number;
}

export interface RouteOptions {
  forceTask?: boolean;
  taskSummaries?: Record<string, string>;
  stage0?: Stage0Result;
}

export interface RouteRequest {
  input: InboundMessage;
  projects: Project[];
  candidateTasks: Task[];
  recentMessages: string[];
  options?: RouteOptions;
}

export type RouteRequestLoader = () => RouteRequest | Promise<RouteRequest>;

export type RouteOutcome =
  | { kind: 'decision'; decision: RouterDecision; stage: 0 | 1; trace: RouterTrace<RouterDecision> }
  | { kind: 'needs_confirmation'; prompt: string; candidateDecision: RouterDecision; trace: RouterTrace<RouterDecision> };

const SUB_ACTION_ALIASES: Record<string, string> = {
  reopen_delivery: 'reopen_unmerged',
  reopen: 'reopen_unmerged',
  continue: 'reopen_unmerged',
  retry: 'supersede_and_rerun',
  spawn_followup: 'spawn_followup_task',
  steer: 'steer_running',
  append: 'append_running',
  queue: 'append_running',
  queue_running: 'append_running',
  clarify: 'answer_clarification',
};

export function extractJsonObject(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return { ok: false, error: 'Router response did not contain a JSON object.' };
  }
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Router JSON root is not an object.' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON syntax.' };
  }
}

export function normalizeRouterPayload(rawObj: Record<string, unknown>, fallbackText: string): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...rawObj };
  if (typeof obj.confidence !== 'number' || Number.isNaN(obj.confidence)) {
    obj.confidence = 0.85;
  } else {
    obj.confidence = Math.max(0, Math.min(1, obj.confidence));
  }

  if (obj.action === 'create_task') {
    if (typeof obj.title === 'string' && obj.title.length > 80) {
      obj.title = obj.title.slice(0, 80);
    }
    if (!obj.title || typeof obj.title !== 'string') {
      obj.title = fallbackText.trim().slice(0, 60) || 'New Task';
    }
    if (obj.projectId === undefined) obj.projectId = null;
  }

  if (obj.action === 'continue_task') {
    if (typeof obj.subAction === 'string' && obj.subAction in SUB_ACTION_ALIASES) {
      obj.subAction = SUB_ACTION_ALIASES[obj.subAction];
    }
    if (typeof obj.subAction !== 'string') {
      obj.subAction = 'reopen_unmerged';
    }
    if (typeof obj.instruction !== 'string' || !obj.instruction.trim()) {
      obj.instruction = fallbackText.trim() || '继续处理';
    }
  }

  return obj;
}

export class PureRouterService {
  constructor(
    private readonly llm: LlmClient | null,
    private readonly ops: OpsRepository,
    private readonly memoryDir: string,
    private readonly queue: { tail: Promise<unknown> } = { tail: Promise.resolve() },
  ) {}

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const job = this.queue.tail.then(work);
    this.queue.tail = job.catch(() => undefined);
    return job;
  }

  enqueueV3<T>(route: (classify: V3Classifier) => Promise<T>): Promise<T> {
    return this.#enqueue(() => route((input) => classifyV3Message(input, this.llm, this.ops)));
  }

  // FIFO serial queue per user prevents duplicate tasks on rapid back-to-back messages.
  // Supports a deferred snapshot loader so priorEvents/candidateTasks/taskSummaries are read inside the serial critical section.
  enqueueRoute(loader: RouteRequestLoader): Promise<RouteOutcome>;
  enqueueRoute(
    input: InboundMessage,
    projects: Project[],
    candidateTasks: Task[],
    recentMessages: string[],
    options?: RouteOptions,
  ): Promise<RouteOutcome>;
  enqueueRoute(
    inputOrLoader: InboundMessage | RouteRequestLoader,
    projects?: Project[],
    candidateTasks?: Task[],
    recentMessages?: string[],
    options?: RouteOptions,
  ): Promise<RouteOutcome> {
    return this.#enqueue(async () => {
      if (typeof inputOrLoader === 'function') {
        const req = await inputOrLoader();
        return this.#routeInternal(req.input, req.projects, req.candidateTasks, req.recentMessages, req.options);
      }
      return this.#routeInternal(
        inputOrLoader,
        projects ?? [],
        candidateTasks ?? [],
        recentMessages ?? [],
        options,
      );
    });
  }

  async #routeInternal(
    input: InboundMessage,
    projects: Project[],
    candidateTasks: Task[],
    recentMessages: string[],
    options?: RouteOptions,
  ): Promise<RouteOutcome> {
    const stage0 = options?.stage0 ?? runStage0Router(input, projects, candidateTasks);
    if (stage0.handled && stage0.decision) {
      const trace: RouterTrace<RouterDecision> = {
        stage: 0,
        systemPrompt: 'Stage 0 deterministic command / #task / @project router',
        userPrompt: input.text,
        rawResponse: JSON.stringify(stage0.decision, null, 2),
        decision: stage0.decision,
        finalAction: stage0.decision.action,
      };
      return { kind: 'decision', decision: stage0.decision, stage: 0, trace };
    }

    if (!this.llm) {
      const decision: RouterDecision = {
        action: 'create_task',
        projectId: stage0.explicitProjectId ?? stage0.matchedProjectId ?? null,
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
          finalAction: decision.action,
        },
      };
    }

    // KV-cache friendly slot order: static -> manual.md -> pinned.md -> projects -> tasks -> recent -> inbound
    const manual = readFileTrimmed(join(this.memoryDir, 'manual.md'), 1800);
    const pinned = readFileTrimmed(join(this.memoryDir, 'pinned.md'), 1500);
    const projSlot = projects
      .map((p) => {
        const paths = p.workspacePaths.map((w) => w.path).join(', ');
        return `- ${p.id}: ${p.name}${paths ? ` [paths: ${paths}]` : ''}${p.description ? ` (${p.description.slice(0, 60)})` : ''}`;
      })
      .join('\n');

    const summaries = options?.taskSummaries ?? {};
    const taskSlot = candidateTasks
      .slice(0, 12)
      .map((t) => {
        const mergedNote = t.mergedAt ? 'merged' : 'unmerged';
        const lastNote = summaries[t.id] ? ` | lastDelivery: ${summaries[t.id]!.slice(0, 500)}` : '';
        return `- ${t.id} [${t.status}/${mergedNote}] (project=${t.projectId ?? 'none'}): ${t.title}${lastNote}`;
      })
      .join('\n');

    const recentSlot = recentMessages.slice(-12).map((m) => `- ${m.slice(0, 500)}`).join('\n');
    const forceHint = options?.forceTask
      ? '\n[OVERRIDE]: User explicitly requested task execution (do NOT return route_to_chat). Choose continue_task if this message continues or supplements a recent task; otherwise choose create_task.'
      : '';

    const userContext = [
      manual ? `## User Manual Rules\n${manual}` : '',
      pinned ? `## User Pinned Memory\n${pinned}` : '',
      `## Active Projects\n${projSlot || '(none)'}`,
      `## Active & Recent Tasks\n${taskSlot || '(none)'}`,
      `## Recent Timeline\n${recentSlot || '(none)'}`,
      `## Inbound Message (${new Date().toISOString().slice(0, 16)})${stage0.matchedProjectId ? ` [matchedProject=${stage0.matchedProjectId}]` : ''}${forceHint}\n${input.text.slice(0, 900)}`,
    ].filter(Boolean).join('\n\n');

    const startedAt = Date.now();
    const promptMessages: ChatCompletionMessage[] = [
      { role: 'system', content: STATIC_ROUTER_PROMPT },
      { role: 'user', content: userContext },
    ];
    const completions = [] as Awaited<ReturnType<LlmClient['completeJson']>>[];
    let completion: Awaited<ReturnType<LlmClient['completeJson']>> | undefined;
    let parseError: string | undefined;
    let decision: RouterDecision = { action: 'route_to_chat', confidence: 0.5 };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      completion = await this.llm.completeJson(attempt === 0 ? promptMessages : [
        { role: 'system', content: `${STATIC_ROUTER_PROMPT}\nYour previous response was invalid. Return corrected schema-valid JSON only.` },
        { role: 'user', content: `${userContext}\n\n[Retry ${attempt + 1}] Correct the previous schema error: ${parseError ?? 'invalid response'}.` },
      ]);
      completions.push(completion);
      const extracted = extractJsonObject(completion.content);
      if (!extracted.ok) {
        parseError = extracted.error;
      } else {
        const normalized = normalizeRouterPayload(extracted.value, input.text);
        const parsed = RouterDecisionSchema.safeParse(normalized);
        if (parsed.success) {
          decision = parsed.data;
          parseError = undefined;
          break;
        }
        parseError = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ');
      }
    }
    const finalCompletion = completion!;
    const latencyMs = Date.now() - startedAt;

    const trace: RouterTrace<RouterDecision> = {
      stage: 1,
      systemPrompt: STATIC_ROUTER_PROMPT,
      userPrompt: userContext,
      rawResponse: completions.map((item, index) => `[attempt ${index + 1}]\n${item.content}`).join('\n'),
      decision,
      finalAction: decision.action,
      parseError,
      model: `${finalCompletion.provider}/${finalCompletion.model}`,
      latencyMs,
    };

    const validProjectId = decision.action === 'create_task' && decision.projectId && projects.some((p) => p.id === decision.projectId)
      ? decision.projectId
      : null;
    const validTaskId = decision.action === 'continue_task' && candidateTasks.some((t) => t.id === decision.taskId)
      ? decision.taskId
      : null;

    for (const item of completions) {
      this.ops.recordUsage({
        source: 'router', projectId: validProjectId, taskId: validTaskId, runId: null, executorId: null,
        provider: item.provider, model: item.model, inputTokens: item.inputTokens, outputTokens: item.outputTokens,
        cacheReadTokens: item.cacheReadTokens, cacheWriteTokens: 0, estimatedCostUsd: item.estimatedCostUsd,
      });
    }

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
