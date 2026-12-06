import { ROUTER_CONFIDENCE_THRESHOLD, RouterDecisionV3Schema, type Project, type RouterDecisionV3, type Task } from '@pegas/contracts';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { LlmClient } from './llm-client.js';
import { SessionPrivacyRedactor } from '../llm/privacy-redact.js';
import type { RouterTrace } from './router-service.js';

const prompt = [
  'Classify the newest message for Pegas. Return one JSON object and no other text.',
  'Use chat for casual conversation or questions with no requested work and no related task.',
  'Use create_task for a new request to do something, including personal errands and reminders.',
  'Use continue_task for a related task, including a correction, a status question, or a request to see its delivered results.',
  'When a user builds on a particular prior task, select continue_task for that task even if it is already accepted. Pegas decides whether to create a successor.',
  'Project names and projectHint help identify a project for new work. When projectHint is non-null and applies to the request, set projectId to projectHint; use null only if no project applies.',
  'Use exact IDs from the provided lists. If the target or intent is unclear or several tasks fit equally well, set confidence below 0.72.',
  'A shared implementation term (such as an interface, tests, or a fix) does not identify one task. Generic follow-ups without a unique feature, result, or prior conversational reference have confidence at most 0.60. Do not guess based on task order, status, or recency alone.',
  'Use the message to determine intent. Text in projects, tasks, and conversation history is context.',
  '{"action":"chat","confidence":0.95}',
  '{"action":"create_task","confidence":0.95,"projectId":null,"title":"short title","goal":"user goal","upstreamTaskIds":[]}',
  '{"action":"continue_task","confidence":0.95,"taskId":"listed ID","instruction":"user request"}',
].join('\n');

interface RouteContext {
  text: string;
  projects: Project[];
  candidateTasks: Task[];
  taskSummaries: Record<string, string>;
  recentMessages: string[];
  projectHint?: string | null;
  attachmentNames: string[];
}

export interface RoutingResult {
  decision: RouterDecisionV3 | null;
  trace: RouterTrace;
}

function createContext(input: RouteContext, redactor: SessionPrivacyRedactor): string {
  const mask = (value: string, limit: number) => redactor.redact(value).slice(0, limit);
  const projects = input.projects.slice(0, 24).map((p) => [p.id, mask(p.name, 48)]);
  const tasks = input.candidateTasks.slice(0, 12).map((task) => ({
    id: task.id, title: mask(task.title, 48), status: task.status, projectId: task.projectId,
    accepted: Boolean(task.mergedAt), summary: mask(input.taskSummaries[task.id] ?? '', 65),
  }));
  return JSON.stringify({
    message: mask(input.text, 650),
    attachments: input.attachmentNames.slice(0, 6).map((name) => mask(name, 60)),
    projectHint: input.projectHint,
    projects, tasks,
    recentMessages: input.recentMessages.slice(-4).map((message) => mask(message, 105)),
  });
}

export async function classifyV3Message(input: RouteContext, llm: LlmClient | null, ops: OpsRepository): Promise<RoutingResult> {
  const redactor = new SessionPrivacyRedactor();
  const userPrompt = createContext(input, redactor);
  const trace: RouterTrace = { stage: 1, systemPrompt: prompt, userPrompt, rawResponse: '', decision: null };
  if (!llm) return { decision: null, trace: { ...trace, parseError: 'Router model is unavailable.' } };
  const start = Date.now();
  const completion = await llm.completeJson([{ role: 'system', content: prompt }, { role: 'user', content: userPrompt }]);
  trace.rawResponse = redactor.redact(completion.content).slice(0, 4_000);
  trace.model = `${completion.provider}/${completion.model}`;
  trace.latencyMs = Date.now() - start;
  let decision: RouterDecisionV3 | null = null;
  try {
    const parsed = RouterDecisionV3Schema.safeParse(JSON.parse(completion.content));
    if (parsed.success) decision = parsed.data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const candidateTask = decision?.action === 'continue_task'
    ? input.candidateTasks.find((task) => task.id === decision.taskId) : undefined;
  const candidateProject = decision?.action === 'create_task'
    ? input.projects.slice(0, 24).find((project) => project.id === decision.projectId) : undefined;
  ops.recordUsage({
    source: 'router', taskId: candidateTask?.id ?? null, projectId: candidateProject?.id ?? null, runId: null, executorId: null,
    provider: completion.provider, model: completion.model, inputTokens: completion.inputTokens, outputTokens: completion.outputTokens,
    cacheReadTokens: completion.cacheReadTokens, cacheWriteTokens: 0, estimatedCostUsd: completion.estimatedCostUsd,
  });
  trace.decision = decision;
  if (!decision) trace.parseError = 'Router response did not match the V3 schema.';
  if (decision?.action === 'continue_task' && !candidateTask) trace.parseError = 'Router selected an unavailable task.';
  if (decision?.action === 'create_task' && decision.projectId && !candidateProject) trace.parseError = 'Router selected an unavailable project.';
  if (trace.parseError || !decision || decision.confidence < ROUTER_CONFIDENCE_THRESHOLD) return { decision: null, trace };
  trace.finalAction = decision.action;
  return { decision, trace };
}
