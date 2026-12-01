import { randomUUID } from 'node:crypto';
import { MemoryCategorySchema, parseMemoryUntil, PermissionPolicyConfigSchema } from '@pegas/contracts';
import { AutoGuardPipeline, type ClassifierHook } from '../../domain/auto-guard.js';
import type { ChatCompletionMessage } from '../../domain/llm-client.js';
import type { MemoryService } from '../../domain/memory-service.js';
import type { SettingsService } from '../../domain/settings-service.js';
import { RunTaintTracker } from '../../domain/taint-tracker.js';
import { SessionPrivacyRedactor } from '../../llm/privacy-redact.js';
import type { TransactionManager } from '../../storage/db.js';
import type { AlwaysOnRepository } from '../../storage/repositories/always-on-repo.js';
import type { MemoryRepository } from '../../storage/repositories/memory-repo.js';
import type { ExecutionRequest, ExecutorAdapter, ExecutorEvent, ExecutorHandle } from '../adapter.js';
import { parseWorkerBudgetProgress } from '../worker-step-budget.js';
import { BUILTIN_TOOLS_PROMPT, executeBuiltinTool } from '../builtin-tools.js';
import {
  buildBuiltinGuardRequest,
  formatParkSummary,
  isExternalObservationTool,
  seedRunTaintTracker,
} from './builtin-guard-helper.js';

export function sanitizeDeliverySummary(raw: string): string {
  let clean = raw
    .replace(/<system>[\s\S]*?(?=\n\n|$)/gi, '')
    .replace(/\{\s*"(?:thought|tool)"[\s\S]*?"args"\s*:\s*\{[\s\S]*?\}\s*\}/g, '')
    .replace(/```json\s*\{\s*"(?:thought|tool)"[\s\S]*?```/gi, '')
    .trim();

  if (!clean) {
    clean = '任务已完成，详细工具调用记录与输出请展开上方「Run 工具调用轨迹」或右侧「只读审计」查看。';
  }
  return clean;
}

function parseAgentStep(raw: string): { thought?: string; tool?: string; args?: Record<string, unknown>; final?: string } | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as { thought?: string; tool?: string; args?: Record<string, unknown>; final?: string };
  } catch {
    return null;
  }
}

export class BuiltinAgentAdapter implements ExecutorAdapter {
  readonly id = 'builtin';

  constructor(
    private readonly settings: SettingsService,
    private readonly memories?: MemoryRepository,
    private readonly tx?: TransactionManager,
    private readonly memoryService?: MemoryService,
    private readonly alwaysOn?: AlwaysOnRepository,
    private readonly classifier?: ClassifierHook,
  ) {}

  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    const active = this.settings.getActiveProvider('chat');
    const ready = Boolean(active.profile.apiKey || active.profile.baseUrl.includes('127.0.0.1') || active.profile.baseUrl.includes('localhost'));
    return { ok: true, detail: ready ? `内置工具执行器就绪 (${active.profile.name}/${active.model})` : '内置执行器就绪（请先配置大模型 Key）' };
  }

  async startRun(request: ExecutionRequest): Promise<ExecutorHandle> {
    let cancelled = false;
    const steers: string[] = [];
    const maxSteps = Math.max(1, request.budgetLimits.maxToolSteps);
    const approvalPolicy = request.approvalPolicy ?? 'ask';
    const guard = new AutoGuardPipeline(PermissionPolicyConfigSchema.parse({ mode: approvalPolicy }), this.classifier);
    const taintTracker = new RunTaintTracker();
    seedRunTaintTracker(taintTracker, request);
    const ownerIntent = request.context.sections?.taskAndHistory?.trim() || request.context.taskBrief;
    const manualExcerpt = request.context.sections?.manualAndPinned?.trim() || undefined;
    const self = this;

    return {
      pgid: process.pid,
      async *events(): AsyncIterable<ExecutorEvent> {
        const attHint = request.context.attachments.length > 0
          ? `Attached files:\n${request.context.attachments.map((a) => `- ${a.originalName} (${a.mimeType}): ${a.path}`).join('\n')}`
          : '';
        const profilePrompt = request.context.sections?.systemPrompt?.trim() || 'You are Pegas Work Worker with real local tool execution permissions.';
        const sysPrompt = [
          profilePrompt,
          `Current working directory: ${request.workingDirectory}`,
          `Active permission policy: ${approvalPolicy}`,
          request.context.userPreferences ? `User preferences:\n${request.context.userPreferences}` : '',
          request.context.projectSummary ? `Project context:\n${request.context.projectSummary}` : '',
          attHint,
          BUILTIN_TOOLS_PROMPT,
          'Also available: {"tool":"schedule_followup","args":{"delaySeconds":900,"prompt":"..."}} to schedule a one-shot follow-up check.',
          'Always respond with valid JSON. When finished, return {"final":"<concise Markdown conclusion only, NEVER include raw tool JSON or <system> logs>"}.',
          'For an interim Pegas budget report use {"budgetProgress":{"completed":[],"remaining":[]}} as the entire JSON response. Your next turn can continue the task.',
        ].filter(Boolean).join('\n\n');

        const messages: ChatCompletionMessage[] = [
          { role: 'system', content: sysPrompt },
          { role: 'user', content: request.context.sections?.taskAndHistory?.trim() || request.context.taskBrief },
        ];

        for (let step = 0; step < maxSteps + 2; step += 1) {
          if (cancelled) {
            yield { type: 'failed', error: 'Cancelled by user.' };
            return;
          }
          while (steers.length > 0) {
            const s = steers.shift()!;
            messages.push({ role: 'user', content: `[User Steer Instruction]: ${s}` });
          }

          let completion;
          try {
            completion = await self.settings.completeChatWithFallback(messages);
          } catch (err) {
            yield { type: 'failed', error: err instanceof Error ? err.message : String(err) };
            return;
          }

          yield {
            type: 'usage',
            provider: completion.provider,
            model: completion.model,
            inputTokens: completion.inputTokens,
            outputTokens: completion.outputTokens,
            cacheReadTokens: completion.cacheReadTokens,
            cacheWriteTokens: 0,
            estimatedCostUsd: completion.estimatedCostUsd,
          };

          const progress = parseWorkerBudgetProgress(completion.content);
          if (progress) {
            yield { type: 'budget_progress', progress };
            messages.push({ role: 'assistant', content: completion.content });
            messages.push({ role: 'user', content: '[Pegas] Progress saved. Continue only within the current budget, or deliver your final result.' });
            continue;
          }
          const parsed = parseAgentStep(completion.content);
          if (!parsed) {
            yield { type: 'completed', summary: sanitizeDeliverySummary(completion.content) };
            return;
          }

          if (parsed.final && !parsed.tool) {
            yield { type: 'completed', summary: sanitizeDeliverySummary(parsed.final) };
            return;
          }

          if (parsed.tool) {
            const callId = `call-${randomUUID().slice(0, 8)}`;
            const args = parsed.args ?? {};
            const argsPreview = JSON.stringify(args).slice(0, 180);

            const { request: guardReq, actionKind } = buildBuiltinGuardRequest({
              toolName: parsed.tool,
              args,
              argsPreview,
              tracker: taintTracker,
              ownerIntent,
              manualExcerpt,
            });
            const guardVerdict = await guard.evaluate(guardReq);

            if (guardVerdict.decision === 'deny' || guardVerdict.decision === 'block_retry') {
              const blockedMsg = guardVerdict.decision === 'block_retry'
                ? `AutoGuard blocked (${guardVerdict.layer}): ${guardVerdict.reason}${guardVerdict.suggestedSafeAlternative ? ` Suggestion: ${guardVerdict.suggestedSafeAlternative}` : ''}`
                : `Denied (${guardVerdict.layer}): ${guardVerdict.reason}`;
              yield { type: 'tool_start', callId, toolName: parsed.tool, argsPreview };
              yield { type: 'tool_end', callId, ok: false, exitCode: 1, outputPreview: blockedMsg };
              messages.push({ role: 'assistant', content: completion.content });
              messages.push({ role: 'user', content: `<system>${blockedMsg}</system>` });
              continue;
            }

            if (guardVerdict.decision === 'park_for_approval') {
              const approvalId = `apr-${randomUUID().slice(0, 8)}`;
              yield {
                type: 'approval_needed',
                approvalId,
                actionKind,
                summary: formatParkSummary(guardVerdict, parsed.tool, argsPreview),
                payloadPreview: String(args.command ?? args.url ?? args.content ?? argsPreview),
                circuitTripped: Boolean(guardVerdict.circuitTripped),
              };
              // True Park-and-Resume: terminate Run immediately to release Worker slot (no memory hang!)
              return;
            }

            yield { type: 'tool_start', callId, toolName: parsed.tool, argsPreview };

            let res: { ok: boolean; exitCode: number; output: string };
            if (parsed.tool === 'schedule_followup' && self.alwaysOn) {
              const fup = self.alwaysOn.scheduleFollowUp({
                taskId: request.taskId,
                delaySeconds: Number(args.delaySeconds ?? 900),
                prompt: String(args.prompt ?? 'Follow-up check'),
                priority: 'normal',
              });
              res = { ok: true, exitCode: 0, output: `Scheduled follow-up ${fup.id} at ${fup.nextFireAt}` };
            } else if (parsed.tool === 'memory_save' && self.memoryService) {
              const rawExpiry = args.until !== undefined ? args.until : args.expiresAt;
              let expiresAt: string | null = null;
              let expiryError: string | null = null;
              if (rawExpiry !== undefined && rawExpiry !== null) {
                if (typeof rawExpiry !== 'string') {
                  expiryError = 'Invalid until value: expected YYYY-MM-DD or ISO-8601 string.';
                } else {
                  const parsedUntil = parseMemoryUntil(rawExpiry);
                  if (!parsedUntil.ok) expiryError = parsedUntil.error;
                  else expiresAt = parsedUntil.expiresAt;
                }
              }
              if (expiryError) {
                res = { ok: false, exitCode: 1, output: expiryError };
              } else {
                const nowIso = new Date().toISOString();
                const cat = MemoryCategorySchema.safeParse(args.category);
                const prop = self.memoryService.proposeCandidate({
                  id: `mem-${randomUUID().slice(0, 8)}`,
                  scope: 'user',
                  projectId: null,
                  tier: 'pinned',
                  category: cat.success ? cat.data : 'fact',
                  content: String(args.content ?? ''),
                  keywords: '',
                  status: 'candidate',
                  sourceType: 'model_inferred',
                  sourceTaskId: request.taskId,
                  sourceEventIds: [],
                  contentHash: '',
                  supersededBy: null,
                  lastRecalledAt: null,
                  deletedAt: null,
                  expiresAt,
                  archivedAt: null,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                });
                const untilNote = expiresAt ? ` [until ${expiresAt.slice(0, 10)}]` : '';
                res = prop.accepted
                  ? { ok: true, exitCode: 0, output: `Proposed memory candidate safely via MemoryService (pending user confirmation)${untilNote}.` }
                  : { ok: false, exitCode: 1, output: prop.reason ?? 'Rejected by memory security scan.' };
              }
            } else {
              res = await executeBuiltinTool(parsed.tool, args, {
                cwd: request.workingDirectory,
                taskId: request.taskId,
                projectId: null,
                memories: self.memories,
                tx: self.tx,
              });
            }

            const redactor = new SessionPrivacyRedactor();
            const safeOutput = redactor.redact(res.output);
            if (isExternalObservationTool(parsed.tool)) {
              taintTracker.recordExternalObservation(safeOutput);
            }
            yield {
              type: 'tool_end',
              callId,
              ok: res.ok,
              exitCode: res.exitCode,
              outputPreview: safeOutput.slice(0, 1800),
            };
            messages.push({ role: 'assistant', content: completion.content });
            messages.push({ role: 'user', content: `<system>Tool ${parsed.tool} result:\n${safeOutput.slice(0, 4000)}</system>` });
            continue;
          }

          yield { type: 'completed', summary: sanitizeDeliverySummary(completion.content) };
          return;
        }

        yield { type: 'completed', summary: '已达到单次最大工具步数，阶段性结果已记录在工具轨迹中。' };
      },
      async steer(instruction: string): Promise<void> {
        taintTracker.recordTrustedText(instruction);
        steers.push(instruction);
      },
      async resolveApproval(): Promise<void> {
        // Park-and-Resume: approvals resume via event_inbox + new Run reading progress.md
      },
      async cancel(): Promise<void> {
        cancelled = true;
      },
    };
  }
}
