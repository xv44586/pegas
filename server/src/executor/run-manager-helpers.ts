import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DecisionContext, Project, Run, RunTriggerKind, Task } from '@pegas/contracts';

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
import { PrivacyMasker } from '../domain/privacy-masker.js';
import type { SettingsService } from '../domain/settings-service.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { AssembledContext, ExecutorEvent, ExecutorLlmBinding } from './adapter.js';
import type { WorktreeManager } from './worktree-manager.js';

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

export async function resolveRunWorkDir(params: {
  task: Task;
  project: Project | null;
  homeDir: string;
  worktrees?: WorktreeManager;
  runId: string;
  resumeRun?: Run;
  candidateWorktreeRoot?: string;
}): Promise<{ workDir: string; branchName: string | null }> {
  const { task, project, homeDir, worktrees, runId, resumeRun, candidateWorktreeRoot } = params;
  if (resumeRun) {
    if (resumeRun.taskId !== task.id || !resumeRun.worktreePath || !existsSync(resumeRun.worktreePath)) {
      throw new Error('上轮工作目录已不可用，无法安全续跑。');
    }
    return { workDir: resumeRun.worktreePath, branchName: resumeRun.branchName };
  }
  if (worktrees && task.workspaceMode.kind === 'git_worktree') {
    const wt = await worktrees.create({
      repoPath: expandHome(task.workspaceMode.repoPath),
      taskId: task.id,
      runId,
      baseBranch: task.workspaceMode.baseBranch,
      bootstrapCmd: candidateWorktreeRoot ? null : project?.worktreeBootstrapCmd ?? null,
    });
    return { workDir: wt.worktreePath, branchName: wt.branchName };
  }
  const rawWorkDir = task.workspaceMode.kind === 'directory'
    ? task.workspaceMode.targetPath
    : project?.workspacePaths.find((w) => w.isPrimary)?.path;
  if (candidateWorktreeRoot && !rawWorkDir) {
    const workDir = join(candidateWorktreeRoot, 'standalone', createHash('sha256').update(task.id).digest('hex'));
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    return { workDir, branchName: null };
  }
  const workDir = expandHome(rawWorkDir ?? homeDir);
  if (!existsSync(workDir)) {
    if (candidateWorktreeRoot) throw new Error('任务工作目录不可用，请重新选择。');
    return { workDir: homeDir, branchName: null };
  }
  return { workDir, branchName: null };
}

export function resolveExecutorLlmBinding(settings?: SettingsService): ExecutorLlmBinding | undefined {
  if (!settings) return undefined;
  const stored = settings.getStored();
  const active =
    stored.providers.find((p) => p.id === stored.activeChatProviderId && p.enabled) ??
    stored.providers.find((p) => p.enabled) ??
    stored.providers[0];
  if (!active) return undefined;
  return {
    protocol: active.protocol,
    providerName: active.name,
    baseUrl: active.baseUrl,
    apiKey: active.apiKey,
    authMode: active.authMode,
    customHeaders: active.customHeaders,
    model: stored.chatModel || active.defaultModel,
  };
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
