import { planInstructions, planRunKey, readCompaction } from '../domain/session-harness.js';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DecisionContext, Project, RunTriggerKind, Task } from '@pegas/contracts';

export interface RunOptions {
  grantedDirs?: string[];
  resumeSessionRef?: string | null;
  resumeFromRunId?: string;
  maxToolSteps?: number;
  durableQueue?: boolean;
  parentRunId?: string | null;
  triggerKind?: RunTriggerKind;
  triggerInstruction?: string | null;
  consumedFollowUpEventIds?: string[];
}
import type { SseHub } from '../api/sse-hub.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import type { UploadedAttachment } from '../api/upload-and-telegram.js';
import type { PegasConfig } from '../config.js';
import type { ContextAssembler } from '../domain/context-assembler.js';
import type { RoleProfileLoader } from '../domain/profile-loader.js';
import { PROJECT_ARTIFACT_INSTRUCTION } from '../domain/project-artifacts.js';
import { readProgressCheckpoint } from '../domain/progress-checkpoint.js';
import { runInputKey, type RunInput } from '../scheduler/approval-resume.js';
import { approvedFollowUpTaskKey, type ApprovedFollowUp } from '../scheduler/approved-followup.js';
import { taskExternalTaintKey, type ExternalMcpTaint } from '../mcp/external-mcp-run.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import { parkedRunProgress } from './run-approval.js';
import type { SettingsService } from '../domain/settings-service.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { AssembledContext, ExecutorEvent, ExecutorLlmBinding } from './adapter.js';
import { describePiRunTools, piRunTools, type PiToolScope } from './adapters/pi-workspace-extension.js';
import type { ExecutorRegistry } from './registry.js';

export async function selectRunExecutor(registry: ExecutorRegistry, id: string, requireHealthy: boolean) {
  const adapter = registry.get(id);
  const health = await adapter.healthCheck().catch(() => ({ ok: false, detail: 'healthcheck error' }));
  if (requireHealthy && !health.ok) throw new Error(health.detail ?? 'V3 Pi RPC is unavailable.');
  return adapter;
}

export function expandHome(raw: string): string {
  const t = raw.trim();
  return t.startsWith('~/') ? join(homedir(), t.slice(2)) : t;
}

export function resolveExecutorStateDir(baseExecutorsDir: string, execId: string, projectId: string | null): string {
  const scope = projectId ? `project-${projectId.replace(/[^a-zA-Z0-9._-]+/g, '_')}` : 'standalone';
  return join(baseExecutorsDir, execId, scope);
}

export function collectUpstreamDeliveries(
  tasks: TaskRepository,
  task: Task,
  currentRunId: string,
): AssembledContext['upstreamDeliveries'] {
  const deliveries: AssembledContext['upstreamDeliveries'] = [];
  for (const upId of task.upstreamTaskIds ?? []) {
    const upTask = tasks.getTask(upId);
    const upRun = tasks.listRunsByTask(upId).find((r) => Boolean(r.summary));
    if (upTask && upRun?.summary) {
      deliveries.push({
        taskId: upId,
        title: upTask.title,
        summary: upRun.summary.slice(0, 1200),
        artifactPaths: tasks.listArtifactsByTask(upId).map((a) => a.filePath),
      });
    }
  }
  if (task.reopenedCount > 0) {
    const prevRun = tasks.listRunsByTask(task.id).find((r) => r.id !== currentRunId && (r.summary || r.errorMessage));
    if (prevRun) {
      deliveries.push({
        taskId: task.id,
        title: `上轮执行结果 (${prevRun.id})`,
        summary: (prevRun.summary ?? prevRun.errorMessage ?? '').slice(0, 1200),
        artifactPaths: tasks.listArtifactsByTask(task.id).map((a) => a.filePath),
      });
    }
  }
  return deliveries;
}

export function parseApprovalGrantPayload(payloadPreview: string): { grantedDirs: string[] } {
  try {
    const parsed = JSON.parse(payloadPreview) as { grantedDirs?: unknown };
    if (Array.isArray(parsed.grantedDirs)) {
      return { grantedDirs: parsed.grantedDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0) };
    }
  } catch {
    // Plain-text payload preview without structured grants
  }
  return { grantedDirs: [] };
}

const DONE_HEADER_RE = /^\s*(?:#{1,3}\s*)?(?:\*\*|__)?(?:状态\s*[:：]\s*)?(?:`?DONE(?:_WITH_CONCERNS)?`?|已完成|✅)\b/i;
const BLOCKED_HEADER_RE = /^\s*(?:#{1,3}\s*)?(?:\*\*|__)?(?:状态\s*[:：]\s*)?(?:`?BLOCKED`?|已阻塞|无法继续|需要人工介入)(?:\*\*|__)?(?:\s*[:：\-—]\s*(.*))?$/i;

export function detectBlockedOutcome(summary: string): { reason: string; detail: string } | null {
  const trimmed = summary.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  if (DONE_HEADER_RE.test(lines[0]!)) return null;

  for (let i = 0; i < Math.min(3, lines.length); i += 1) {
    const m = BLOCKED_HEADER_RE.exec(lines[i]!);
    if (!m) continue;
    const inlineReason = (m[1] ?? '').replace(/^\*+|\*+$/g, '').trim();
    const fallbackNext = lines[i + 1]?.replace(/^[-*>\s]+/, '').trim() ?? '';
    const reason = (inlineReason || fallbackNext || '执行器汇报阻塞，需要人工介入确认。').slice(0, 180);
    return { reason, detail: trimmed };
  }
  return null;
}

export function maybeConvertBlockedToIntervention(summary: string): Extract<ExecutorEvent, { type: 'approval_needed' }> | null {
  const blocked = detectBlockedOutcome(summary);
  if (!blocked) return null;
  const decisionContext: DecisionContext = {
    background: blocked.reason,
    decision: '任务遇到阻塞，请补充说明、处理前置条件后继续执行，或中止当前任务',
    impact: '点击「继续执行」将携带你的补充说明从断点续跑；点击「中止任务」将结束本次任务',
    riskLevel: 'low',
    recommendedOption: '继续执行',
    options: ['继续执行', '中止任务'],
    rawDetail: blocked.detail.slice(0, 2400),
  };
  return {
    type: 'approval_needed',
    approvalId: `apr-${randomUUID().slice(0, 8)}`,
    actionKind: 'human_intervention',
    summary: `任务受阻，需要人工介入：${blocked.reason}`,
    payloadPreview: JSON.stringify({ interventionKind: 'blocked_report', decisionContext }),
    decisionContext,
  };
}

export function resolveExecutorLlmBinding(settings?: SettingsService): ExecutorLlmBinding | undefined {
  if (!settings) return undefined;
  const stored = settings.getStored();
  const active =
    stored.providers.find((p) => p.id === stored.activeChatProviderId && p.enabled) ??
    stored.providers.find((p) => p.enabled) ??
    stored.providers[0];
  if (!active) return undefined;
  const model = stored.chatModel || active.defaultModel;
  return {
    protocol: active.protocol,
    providerName: active.name,
    baseUrl: active.baseUrl,
    apiKey: active.apiKey,
    authMode: active.authMode,
    customHeaders: active.customHeaders,
    model,
    providerId: active.id,
    visionEnabled: active.protocol === 'openai-chat' && active.enabled && active.visionModel === model
      && (!active.authMode || active.authMode === 'bearer') && Object.keys(active.customHeaders ?? {}).length === 0,
  };
}

export function imageBindingCurrent(settings: SettingsService | undefined, initial: ExecutorLlmBinding | undefined): boolean {
  if (!initial?.visionEnabled) return false;
  const current = resolveExecutorLlmBinding(settings);
  return current?.visionEnabled === true && current.providerId === initial.providerId && current.model === initial.model
    && current.baseUrl === initial.baseUrl && current.apiKey === initial.apiKey && current.authMode === initial.authMode
    && Object.keys(current.customHeaders ?? {}).length === 0;
}

export function assembleRunContext(params: {
  config: PegasConfig; ops: OpsRepository; tasks: TaskRepository; alwaysOn?: AlwaysOnRepository;
  contextAssembler?: ContextAssembler; profiles?: RoleProfileLoader;
  task: Task; runId: string; project: Project | null; attachments?: UploadedAttachment[];
  instruction?: string; resumeFromRunId?: string; budgetInstruction: string; attachmentCatalog?: AssembledContext['attachmentCatalog']; piToolScope?: PiToolScope;
}) {
  const { config, ops, tasks, alwaysOn, contextAssembler, profiles, task, runId, project, attachments, instruction, resumeFromRunId, budgetInstruction } = params;
  const input = config.piRpcBinary ? ops.getKv<RunInput>(runInputKey(runId)) : null;
  if (config.piRpcBinary) ops.setKv(runInputKey(runId), { ...input, attachments: attachments ?? [] } satisfies RunInput);
  const goal = input?.redirectedGoal ?? task.clarifiedGoal ?? (input ? task.intent : null);
  const mergedGoal = instruction && goal ? `${goal}\n\n[继续指令] ${instruction}` : instruction ?? goal ?? task.intent;
  const answers = input?.clarifications?.map(({ question, answer }) => `问题：${question}\n用户答复：${answer}`).join('\n\n');
  const compacted = readCompaction(ops, task.id);
  const planning = ops.getKv(planRunKey(runId));
  const effectiveTask: Task = { ...task, clarifiedGoal: [mergedGoal,
    planning ? planInstructions : null, answers ? `## 用户已确认的澄清\n${answers}` : null, PROJECT_ARTIFACT_INSTRUCTION, budgetInstruction].filter(Boolean).join('\n\n') };
  const followUp = ops.getKv<ApprovedFollowUp>(approvedFollowUpTaskKey(task.id));
  if (followUp) {
    const taintKey = taskExternalTaintKey(task.id);
    const sourceTaint = ops.getKv<ExternalMcpTaint>(taskExternalTaintKey(followUp.sourceTaskId));
    if (sourceTaint && !ops.getKv(taintKey)) ops.setKv(taintKey, sourceTaint);
  }
  const upstreamDeliveries = collectUpstreamDeliveries(tasks, task, runId);
  const exposedAttachments = config.piRpcBinary ? undefined : attachments;
  if (!contextAssembler) {
    const assembled = buildFallbackAssembledContext(effectiveTask, project, exposedAttachments, upstreamDeliveries);
    if (compacted) assembled.context.taskBrief += '\n\nprogress.md\n' + compacted.checkpoint;
    assembled.context.attachmentCatalog = params.attachmentCatalog;
    return assembled;
  }
  return contextAssembler.assembleAndFreeze({ task: effectiveTask, runId, project, attachments: exposedAttachments,
    attachmentCatalog: params.attachmentCatalog, upstreamDeliveries,
    toolsAndMcpText: params.piToolScope && describePiRunTools(piRunTools(params.piToolScope)),
    progressMarkdown: [...new Set([compacted?.checkpoint.trim(), parkedRunProgress(tasks, task.id, resumeFromRunId)
      ?? readProgressCheckpoint(config.artifactsDir, task.id)].filter(Boolean))].join('\n\n'),
    profile: profiles?.load(effectiveTask.workerProfile),
    pastMessages: alwaysOn?.listPastMessageDigests(15, task.id).filter(m => !compacted || m.sentAt > compacted.at),
  });
}

export function buildFallbackAssembledContext(
  effectiveTask: Task,
  project: Project | null,
  attachments?: AssembledContext['attachments'],
  upstreamDeliveries?: AssembledContext['upstreamDeliveries'],
): { context: AssembledContext; snapshotPath: string | null } {
  const masker = new PrivacyMasker();
  const maskedUpstream = (upstreamDeliveries ?? []).map((u) => ({
    ...u,
    title: masker.mask(u.title),
    summary: masker.mask(u.summary),
  }));
  return {
    context: {
      userPreferences: '',
      projectSummary: project ? masker.mask(`${project.name}: ${project.description}`) : null,
      nativeInstructionHints: [],
      secondaryReadOnlyPaths: [],
      taskBrief: masker.mask(effectiveTask.clarifiedGoal ?? effectiveTask.intent),
      attachments: attachments ?? [],
      upstreamDeliveries: maskedUpstream,
      tokenBreakdown: {
        systemPrompt: 0,
        manualAndPinned: 0,
        projectInstructions: 0,
        toolsAndMcp: 0,
        taskAndHistory: 120,
        toolResults: 0,
        userPreferences: 0,
        projectSummary: 0,
        taskBrief: 120,
        upstreamDeliveries: 0,
        total: 120,
        windowSize: 128000,
        compactAtTokens: 108800,
        cacheHitRatio: 0,
        source: 'estimated' as const,
      },
    },
    snapshotPath: null,
  };
}

export function recordRunProgressNote(ops: OpsRepository, sse: SseHub, taskId: string, runId: string, text: string): void {
  const createdAt = new Date().toISOString();
  ops.appendAudit({ taskId, runId, entryType: 'progress_note', summary: text.slice(0, 200), detail: { text } });
  sse.broadcast({ type: 'run_progress_note', taskId, runId, noteId: `note-${randomUUID().slice(0, 8)}`, text, createdAt });
}

export function recordRunFailure(tasks: TaskRepository, ops: OpsRepository, sse: SseHub, task: Task, runId: string, executorId: string, error: string): void {
  const taskId = task.id;
  const recorded = tasks.markRunFailed(runId, error, {
    taskId, executorId, executionMode: 'standard', expectedActiveRunId: task.activeRunId,
  });
  if (!recorded) return;
  ops.appendAudit({ taskId, runId, entryType: 'run_failed', summary: error.slice(0, 300), detail: { error } });
  sse.broadcast({ type: 'task_updated', taskId, status: tasks.getTask(taskId)?.status ?? 'failed' });
  sse.broadcast({ type: 'timeline_updated', eventId: `run-failed:${runId}`, taskId });
}

export function recordRunCancellation(params: {
  tasks: TaskRepository; ops: OpsRepository; taskId: string; runId: string | null;
  status: 'cancelled' | 'superseded'; keepTaskStatus: boolean; decisions?: AlwaysOnRepository;
}): boolean {
  const { tasks, ops, taskId, runId, status, keepTaskStatus } = params;
  return ops.inTransaction(() => {
    if (runId) {
      tasks.finishRun(runId, status, null, status === 'superseded' ? 'Superseded by a newer run.' : 'Cancelled by user.');
      ops.expireRunApprovals(taskId, runId);
      ops.deleteKv(`resume.payload.${runId}`);
    }
    if (keepTaskStatus || tasks.getTask(taskId)?.activeRunId !== runId) return false;
    tasks.updateTaskStatus(taskId, 'cancelled');
    if (runId) params.decisions?.suppressRunDecisionNotifications(runId);
    return true;
  });
}

export function recordScheduledOutcome(ops: OpsRepository, tasks: TaskRepository, sse: SseHub, cancelled: Set<string>, runId: string, taskId: string, ok: boolean, errorMessage?: string): void {
  try {
    type Origin = { scheduleId: string; occurrenceKey: string };
    const origin = ops.getKv<Origin | null>(`schedule.task_origin.${taskId}`) ?? ops.getKv<Origin | null>(`schedule.run_origin.${runId}`);
    if (!origin?.scheduleId) return;
    ops.setKv(`schedule.task_origin.${taskId}`, null);
    ops.setKv(`schedule.run_origin.${runId}`, null);
    if (!ok && (cancelled.has(runId) || tasks.getTask(taskId)?.status === 'cancelled')) return;
    if (ok) { ops.resetScheduleFailures(origin.scheduleId, origin.occurrenceKey); return; }
    const res = ops.recordScheduleFailure(origin.scheduleId, errorMessage || 'Worker failed', 3, origin.occurrenceKey);
    if (res.tripped) sse.recordLog('warn', 'scheduler', `定时任务 ${origin.scheduleId} 连续失败 3 次已自动熔断`, taskId);
  } catch { /* best-effort */ }
}
