import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Project, Run, Task, WorkerQuestion } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { AttachmentToolScope } from '../bridge/attachment-tools.js';
import { attachmentFormat, readUploadedImage, readUploadedText, type UploadedAttachment } from '../domain/uploaded-attachments.js';
import { runInputKey, type RunInput } from '../scheduler/approval-resume.js';
import { approvedFollowUpTaskKey, followUpWorkspaceMatches, type ApprovedFollowUp } from '../scheduler/approved-followup.js';
import type { WorkspaceToolScope } from '../bridge/workspace-tools.js';
import { classifyCommand, decideCommandExecution } from '../bridge/command-policy.js';
import { runControlledCommand } from '../bridge/command-runner.js';
import { snapshotWorkspaceFile } from '../bridge/workspace-snapshots.js';
import { createWorkerMemoryTools } from '../bridge/worker-memory-tools.js';
import type { MemoryService } from '../domain/memory-service.js';
import type { BudgetLimits } from '../domain/budget-guard.js';
import { HttpError } from '../domain/errors.js';
import type { StoredTelegramSettings } from '../domain/settings-service.js';
import { bindRunWorkspacePolicy, runWorkspacePolicy, type ApprovalPolicy } from '../domain/workspace-policy.js';
import { taskExternalTaintKey, type ExternalMcpTaint } from '../mcp/external-mcp-run.js';
import { recordCuaSetup } from '../mcp/cua-receipt.js';
import { externalWriteControl } from '../mcp/external-write-approval.js';
import type { LocalBridgeServer } from '../bridge/local-bridge.js';
import type { PegasConfig } from '../config.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { isUnchangedProjectTree, readLocalGit } from './controlled-git.js';
import { directoryIdentity, getCandidateSource, matchesSource, protectedProjectRoot, selectedPath, type WorkspaceSource } from './run-workspace-source.js';
import { expandHome, recordRunProgressNote, type RunOptions } from './run-manager-helpers.js';
import { parseWorkerBudgetProgress, reserveToolStep, type WorkerStepBudget } from './worker-step-budget.js';
import { enableProjectCheck } from './project-checks.js';
import { projectCommandControl } from './project-command-approval.js';
import { parkWorkerClarification } from './worker-clarification.js';
import { applyWorkspaceEditTicket, parkWorkspaceEdit } from './workspace-approval.js';
import { applyRunCommandTicket, parkRunCommand, runCommandTicketKey } from './command-approval.js';
import { applyReminderTicket, parkReminder } from './reminder-approval.js';
import { installSkill, snapshotSkills } from '../domain/skill-store.js';
import type { WorktreeManager } from './worktree-manager.js';
interface Workspace {
  workDir: string;
  branchName: string | null;
  baseHead?: string;
  requiresWriteApproval?: boolean;
  authorizeToolWorkspace?: () => string;
  authorizeExternal?: (alias: string) => string;
  authorizeLegacyTicketRoot?: (alias: string) => string;
  externalAliases?: string[];
}
interface ExternalDirectory {
  alias: string;
  root: string;
  identity: string;
}

interface WorkspaceBinding extends Workspace {
  taskId: string;
  projectId: string | null;
  source: WorkspaceSource;
  identity: string;
  stopped?: boolean;
  externalDirectories?: ExternalDirectory[];
}

function bindingMatchesDisk(binding: WorkspaceBinding, root: string): boolean {
  const { workDir, branchName, source } = binding;
  try {
    if (realpathSync(workDir) !== workDir || directoryIdentity(workDir) !== binding.identity) return false;
    if (!branchName) return workDir === source.path && !source.gitCommonDir;
    if (!source.gitCommonDir || dirname(workDir) !== realpathSync(root)) return false;
    const top = readLocalGit(workDir, ['rev-parse', '--show-toplevel']).trim();
    const common = readLocalGit(workDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    const branch = readLocalGit(workDir, ['symbolic-ref', '--short', 'HEAD']).trim();
    return Boolean(top && common && realpathSync(top) === workDir && realpathSync(common) === source.gitCommonDir && branch === branchName);
  } catch {
    return false;
  }
}

async function candidateWorkspace(params: {
  task: Task; source: WorkspaceSource; root: string; worktrees?: WorktreeManager; runId: string;
  previous: Run | null; previousBinding: WorkspaceBinding | null; strictResume: boolean;
}): Promise<WorkspaceBinding> {
  const { task, source, root, worktrees, runId, previous, previousBinding, strictResume } = params;
  if (previous?.taskId === task.id && !previous.worktreeCleanedAt && previousBinding?.taskId === task.id
    && previousBinding.projectId === task.projectId && previousBinding.workDir === previous.worktreePath
    && previousBinding.branchName === previous.branchName && matchesSource(source, previousBinding.source)
    && bindingMatchesDisk(previousBinding, root)) return previousBinding;
  if (strictResume) throw new Error('上轮工作目录归属已变化或目录不可用，请重新选择工作区。');

  let workDir = source.path;
  let branchName: string | null = null;
  if (source.gitCommonDir) {
    if (!worktrees) throw new Error('事项工作区服务不可用。');
    const workspace = await worktrees.create({
      repoPath: source.path, taskId: task.id, runId, controlledCheckout: true,
      baseBranch: task.workspaceMode.kind === 'git_worktree' ? task.workspaceMode.baseBranch : 'HEAD',
    });
    workDir = realpathSync(workspace.worktreePath);
    branchName = workspace.branchName;
  }
  const baseHead = branchName ? readLocalGit(workDir, ['rev-parse', 'HEAD']).trim() : undefined;
  return { taskId: task.id, projectId: task.projectId, source, workDir, branchName, baseHead, identity: directoryIdentity(workDir) };
}

async function legacyWorkspace(task: Task, project: Project | null, runId: string, resumeRun: Run | null, home: string, worktrees?: WorktreeManager): Promise<Workspace> {
  if (resumeRun) {
    if (resumeRun.taskId !== task.id || !resumeRun.worktreePath || !existsSync(resumeRun.worktreePath)) {
      throw new Error('上轮工作目录已不可用，无法安全续跑。');
    }
    return { workDir: resumeRun.worktreePath, branchName: resumeRun.branchName };
  }
  if (worktrees && task.workspaceMode.kind === 'git_worktree') {
    const workspace = await worktrees.create({
      repoPath: expandHome(task.workspaceMode.repoPath), taskId: task.id, runId,
      baseBranch: task.workspaceMode.baseBranch, bootstrapCmd: project?.worktreeBootstrapCmd ?? null,
    });
    return { workDir: workspace.worktreePath, branchName: workspace.branchName };
  }
  const raw = task.workspaceMode.kind === 'git_worktree' ? project?.workspacePaths.find((w) => w.isPrimary)?.path : selectedPath(task, project);
  const workDir = expandHome(raw ?? home);
  return { workDir: existsSync(workDir) ? workDir : home, branchName: null };
}

export async function prepareRunWorkspace(params: {
  task: Task; runId: string; runOpts?: RunOptions; homeDir: string; candidateRoot?: string;
  tasks: TaskRepository; projects: ProjectRepository; ops: OpsRepository; worktrees?: WorktreeManager;
}): Promise<(Workspace & { project: Project | null }) | null> {
  const { task, runId, runOpts, homeDir, candidateRoot, tasks, projects, ops, worktrees } = params;
  const project = task.projectId ? projects.getById(task.projectId) : null;
  const getCurrent = () => {
    const current = tasks.getTask(task.id);
    return current?.activeRunId === runId && current.status === 'running' ? current : null;
  };
  const sameSelection = (current: Task) => current.projectId === task.projectId
    && JSON.stringify(current.workspaceMode) === JSON.stringify(task.workspaceMode);
  const strictResume = Boolean(runOpts?.resumeFromRunId);
  if (!candidateRoot) {
    const resume = runOpts?.resumeFromRunId ? tasks.getRun(runOpts.resumeFromRunId) : null;
    if (strictResume && !resume) throw new Error('上轮运行记录已不可用，无法安全续跑。');
    const result = await legacyWorkspace(task, project, runId, resume, homeDir, worktrees);
    if (result.branchName) tasks.setRunWorkspace(runId, result.workDir, result.branchName);
    return { ...result, project };
  }

  const current = getCurrent();
  if (!current) return null;
  if (!sameSelection(current)) throw new Error('事项工作区在派发前已变化，请重新运行。');
  const previousId = runOpts?.resumeFromRunId ?? (runOpts?.triggerKind === 'rework_child' ? runOpts.parentRunId : null);
  const previous = previousId ? tasks.getRun(previousId) : null;
  const previousBinding = previous ? ops.getKv<WorkspaceBinding>(`run.workspace.${previous.id}`) : null;
  const canReuse = previous && previousBinding?.stopped;
  const followUp = ops.getKv<ApprovedFollowUp>(approvedFollowUpTaskKey(task.id));
  const approvedWorkspace = followUp ? ops.getKv<WorkspaceBinding>(`run.workspace.${followUp.sourceRunId}`) : null;
  const validateFollowUp = (selected: WorkspaceSource, currentProject: Project | null) => {
    if (!followUp) return;
    const original = tasks.getTask(followUp.sourceTaskId);
    if (!original || !approvedWorkspace || approvedWorkspace.taskId !== original.id || approvedWorkspace.projectId !== followUp.projectId
      || !followUpWorkspaceMatches(followUp, original, currentProject)
      || ((followUp.projectId !== null || followUp.workspaceMode.kind !== 'none') && !matchesSource(approvedWorkspace.source, selected))) {
      throw new Error('批准跟进时的事项或项目工作区已变化，请重新安排。');
    }
  };
  const source = getCandidateSource(task, project, candidateRoot, homeDir);
  validateFollowUp(source, project);
  const binding = await candidateWorkspace({
    task, source, root: candidateRoot, worktrees, runId, strictResume,
    previous: canReuse ? previous : null,
    previousBinding: canReuse ? previousBinding : null,
  });
  if (!bindingMatchesDisk(binding, candidateRoot)) throw new Error('事项工作区在派发前已变化，请重新运行。');
  const latest = getCurrent();
  // Creation can finish after cancellation or rebinding. Keep the original Run's directory discoverable.
  recordWorkspace(tasks, ops, runId, { ...binding, stopped: !latest });
  if (!latest) return null;
  const latestProject = latest.projectId ? projects.getById(latest.projectId) : null;
  try {
    const latestSource = getCandidateSource(latest, latestProject, candidateRoot, homeDir);
    validateFollowUp(latestSource, latestProject);
    if (!sameSelection(latest) || !matchesSource(binding.source, latestSource)) {
      throw new Error('事项工作区在派发前已变化，请重新运行。');
    }
  } catch (error) {
    noteWorkspaceStopped(ops, runId);
    throw error;
  }
  const permitted = followUp ? approvedWorkspace?.externalDirectories ?? [] : strictResume ? previousBinding?.externalDirectories ?? [] : null;
  const externalDirectories = (latestProject?.workspacePaths ?? []).flatMap(({ alias, isPrimary }) => {
    if (isPrimary) return [];
    try {
      const root = projectExternalRoot(latestProject, alias, homeDir);
      const identity = directoryIdentity(root);
      return !permitted || permitted.some((entry) => entry.alias === alias && entry.root === root && entry.identity === identity)
        ? [{ alias, root, identity }] : [];
    } catch {
      return [];
    }
  });
  recordWorkspace(tasks, ops, runId, { ...binding, externalDirectories, stopped: false });
  const hasAuthorizedDirectory = Boolean(binding.branchName || task.projectId !== null || task.workspaceMode.kind === 'directory');
  const authorizeToolWorkspace = hasAuthorizedDirectory ? () => {
    const changed = () => new HttpError(409, 'workspace_changed', 'The current Run no longer owns the workspace.');
    const current = getCurrent();
    const run = tasks.getRun(runId);
    const persisted = ops.getKv<WorkspaceBinding>(`run.workspace.${runId}`);
    if (!current || !sameSelection(current) || run?.taskId !== task.id || run.status !== 'running'
      || run.worktreePath !== binding.workDir || run.branchName !== binding.branchName
      || !persisted || persisted.stopped || persisted.identity !== binding.identity
      || persisted.taskId !== task.id || persisted.projectId !== task.projectId
      || persisted.workDir !== binding.workDir || persisted.branchName !== binding.branchName) throw changed();
    try {
      const activeProject = current.projectId ? projects.getById(current.projectId) : null;
      const activeSource = getCandidateSource(current, activeProject, candidateRoot, homeDir);
      validateFollowUp(activeSource, activeProject);
      if (matchesSource(binding.source, activeSource)
        && bindingMatchesDisk(binding, candidateRoot)) return binding.workDir;
    } catch {
      // An unavailable project, directory, or Git binding has the same recovery path.
    }
    throw changed();
  } : undefined;
  const authorizeExternal = task.projectId ? (alias: string) => {
    const allowed = externalDirectories.find((entry) => entry.alias === alias);
    const project = projects.getById(task.projectId!);
    try {
      const root = projectExternalRoot(project, alias, homeDir);
      if (allowed && allowed.root === root && allowed.identity === directoryIdentity(root)) return root;
    } catch {
      // Missing, moved and revoked directories all lose authorization.
    }
    throw externalDirectoryDenied();
  } : undefined;
  const authorizeLegacyTicketRoot = strictResume && previousBinding && !previousBinding.externalDirectories && task.projectId
    ? (alias: string) => projectExternalRoot(projects.getById(task.projectId!), alias, homeDir)
    : undefined;
  return { workDir: binding.workDir, branchName: binding.branchName, baseHead: binding.baseHead,
    requiresWriteApproval: hasAuthorizedDirectory && !binding.branchName, project: latestProject,
    authorizeToolWorkspace, authorizeExternal, authorizeLegacyTicketRoot, externalAliases: externalDirectories.map((entry) => entry.alias) };
}

function processGroupGone(pgid: number | null): boolean {
  if (!pgid || pgid < 2 || pgid === process.pid) return false;
  try {
    process.kill(process.platform === 'win32' ? pgid : -pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export async function waitForParkedWorker(
  { tasks, ops, sse }: { tasks: TaskRepository; ops: OpsRepository; sse: SseHub },
  taskId: string, runId: string, previousRunId: string | undefined, stopping: () => boolean,
): Promise<boolean> {
  if (!previousRunId) return true;
  const previous = tasks.getRun(previousRunId);
  if (previous?.taskId !== taskId || previous.status !== 'waiting_approval' || !previous.pgid) return true;
  const key = `run.workspace.${previousRunId}`;
  const binding = ops.getKv<WorkspaceBinding>(key);
  if (binding?.stopped) return true;
  if (!processGroupGone(previous.pgid)) recordRunProgressNote(ops, sse, taskId, runId, '已收到审批决定，正在等待上一轮执行器退出。');
  while (!stopping()) {
    const queued = tasks.getTask(taskId);
    if (queued?.status !== 'queued' || queued.activeRunId !== runId) return false;
    if (ops.getKv<WorkspaceBinding>(key)?.stopped) return true;
    if (processGroupGone(previous.pgid)) {
      noteWorkspaceStopped(ops, previousRunId);
      return true;
    }
    await delay(200, undefined, { ref: false });
  }
  return false;
}

function externalDirectoryDenied(): HttpError {
  return new HttpError(403, 'workspace_path_denied', 'Choose a registered secondary directory in this project.');
}

function projectExternalRoot(project: Project | null, alias: string, homeDir: string): string {
  if (project?.archivedAt) throw externalDirectoryDenied();
  const matches = project?.workspacePaths.filter((path) => path.alias === alias) ?? [];
  if (matches.length !== 1 || matches[0]!.isPrimary || !isAbsolute(expandHome(matches[0]!.path))) throw externalDirectoryDenied();
  const raw = expandHome(matches[0]!.path);
  let root: string;
  try {
    root = realpathSync(raw);
    if (!statSync(root).isDirectory()) throw externalDirectoryDenied();
  } catch {
    throw externalDirectoryDenied();
  }
  if (protectedProjectRoot(raw, root, homeDir)) throw externalDirectoryDenied();
  return root;
}

function recordWorkspace(tasks: TaskRepository, ops: OpsRepository, runId: string, binding: WorkspaceBinding): void {
  ops.inTransaction(() => {
    tasks.setRunWorkspace(runId, binding.workDir, binding.branchName);
    ops.setKv(`run.workspace.${runId}`, binding);
  });
}

export function noteWorkspaceStopped(ops: OpsRepository, runId: string | null | undefined): void {
  if (!runId) return;
  const key = `run.workspace.${runId}`;
  const binding = ops.getKv<WorkspaceBinding>(key);
  if (binding && !binding.stopped) ops.setKv(key, { ...binding, stopped: true });
}

export function createWorkspaceToolScope(params: {
  authorizeToolWorkspace: () => string;
  initialPolicy: ApprovalPolicy;
  readPolicy: () => ApprovalPolicy;
  checkRunning: () => boolean;
  budget: WorkerStepBudget;
  limits: BudgetLimits;
  ops: OpsRepository;
  authorizeExternal?: WorkspaceToolScope['authorizeExternal'];
  requiresWriteApproval?: boolean;
  snapshotBeforeWrite?: WorkspaceToolScope['snapshotBeforeWrite'];
  runCommand?: WorkspaceToolScope['runCommand'];
  parkEdit?: WorkspaceToolScope['parkEdit'];
  requiresReview?: WorkspaceToolScope['requiresReview'];
  abortPark?: WorkspaceToolScope['abortPark'];
}): WorkspaceToolScope {
  const { authorizeToolWorkspace, initialPolicy, readPolicy, checkRunning, budget, limits, ops } = params;
  return {
    authorize() {
      if (!checkRunning()) throw new HttpError(409, 'run_changed', 'The Run is stopping.');
      return { root: authorizeToolWorkspace(), canEdit: initialPolicy !== 'read_only' && readPolicy() !== 'read_only' };
    },
    authorizeExternal: params.authorizeExternal,
    requiresWriteApproval: params.requiresWriteApproval,
    snapshotBeforeWrite: params.snapshotBeforeWrite,
    runCommand: params.runCommand,
    parkEdit: params.parkEdit,
    requiresReview: params.requiresReview,
    abortPark: params.abortPark,
    reserve: () => reserveToolStep(ops, budget, limits),
  };
}

export async function prepareWorkspaceControls(params: {
  config: PegasConfig; ops: OpsRepository; bridge?: LocalBridgeServer; workspace: Workspace & { project: Project | null };
  memoryService?: MemoryService; projects: ProjectRepository;
  task: Task; runId: string; budget: WorkerStepBudget; attachments?: UploadedAttachment[]; readPolicy: () => ApprovalPolicy; checkRunning: () => boolean;
  canReadImages: () => boolean; readTelegram?: () => StoredTelegramSettings | undefined;
  publishProgress: (text: string) => void;
  approvals: { ledger: Parameters<typeof parkWorkerClarification>[0] & Parameters<typeof parkWorkspaceEdit>[0]; stop: (failure?: string) => void };
}) {
  const { config, ops, bridge, workspace, task, runId, budget, readPolicy, checkRunning, approvals: { ledger } } = params;
  const run = config.piRpcBinary ? ledger.tasks.getRun(runId) : null;
  const parentPolicy = run?.triggerKind === 'resume_child' ? runWorkspacePolicy(ops, run.parentRunId) : null;
  const policy = readPolicy();
  const followUpPolicy = ops.getKv<ApprovedFollowUp>(approvedFollowUpTaskKey(task.id))?.policy;
  const approvalPolicy = config.piRpcBinary ? bindRunWorkspacePolicy(ops, runId, policy, parentPolicy, followUpPolicy) : policy;
  const limits = { maxRunUsd: config.maxRunUsd, maxRunToolSteps: budget.limit, maxDailyUsd: config.maxDailyUsd };
  const grantedAttachments = new Set(params.attachments?.map(({ id }) => id));
  const taintKey = taskExternalTaintKey(task.id);
  let imageCharacters = 0;
  const attachmentTools: AttachmentToolScope | undefined = config.piRpcBinary && bridge && grantedAttachments.size ? {
    catalog: (params.attachments ?? []).map(({ id, originalName }) => ({ id, name: originalName, format: attachmentFormat(originalName) })),
    reserve: () => {
      if (!checkRunning()) throw new HttpError(409, 'run_changed', 'The Run is stopping.');
      reserveToolStep(ops, budget, limits);
    },
    read: (id, offset) => {
      const attachment = grantedAttachments.has(id) && ops.getKv<RunInput>(runInputKey(runId))?.attachments.find((item) => item.id === id);
      if (!attachment) throw new HttpError(403, 'attachment_not_granted', 'This attachment was not assigned to the current Run.');
      if (attachmentFormat(attachment.originalName) !== 'image') return readUploadedText(config.inboxFilesDir, attachment, ops);
      if (!params.canReadImages()) throw new HttpError(415, 'attachment_vision_disabled', '请在模型设置为当前模型启用读图后重试。');
      if (offset !== 0) throw new HttpError(400, 'attachment_offset_invalid', '读取图片时请留空 offset。');
      const image = readUploadedImage(config.inboxFilesDir, attachment, ops);
      // Pi reports its message history in one RPC record. Leave room for the text alongside the images.
      if (imageCharacters + image.data.length > 5_500_000) {
        throw new HttpError(413, 'attachment_image_run_limit', '本轮已达到图片读取总量，请分开处理图片。');
      }
      ops.setKv(taintKey, { serverId: 'attachment', tool: 'read_attachment' } satisfies ExternalMcpTaint);
      imageCharacters += image.data.length;
      return image;
    },
  } : undefined;
  const canWrite = () => checkRunning() && approvalPolicy !== 'read_only' && readPolicy() !== 'read_only';
  const canDraftSkill = () => canWrite() && task.projectId === null && ledger.tasks.getTask(task.id)?.projectId === null;
  const requireSkillWrite = () => {
    if (!canDraftSkill()) throw new HttpError(403, 'skill_write_unavailable', '当前权限或运行状态不允许保存 Skill。');
  };
  const externalMcp = config.piRpcBinary ? bridge?.createExternalMcpRun({
    runId, taskId: task.id, profile: task.workerProfile,
    mayControlCua: canWrite, write: externalWriteControl(params.approvals.ledger, task, runId, config.homeDir, canWrite, params.approvals.stop),
    assertRunning: () => {
      if (!checkRunning() || bridge?.toolsPaused) throw new HttpError(409, 'run_changed', 'The Run is stopping.');
    },
    reserve: () => reserveToolStep(ops, budget, limits),
    markTainted: (source) => ops.setKv(taintKey, source),
    recordCuaSetup: (bundleId) => recordCuaSetup(params.approvals.ledger, task.id, runId, task.workerProfile, bundleId),
  }) : undefined;
  const scope = bridge && (workspace.authorizeToolWorkspace || config.piRpcBinary) ? createWorkspaceToolScope({
    authorizeToolWorkspace: workspace.authorizeToolWorkspace ?? (() => {
      throw new HttpError(403, 'workspace_tools_unavailable', 'This Run has no workspace file access.');
    }), initialPolicy: approvalPolicy, readPolicy, budget, ops, checkRunning,
    authorizeExternal: workspace.authorizeExternal,
    requiresWriteApproval: workspace.requiresWriteApproval,
    snapshotBeforeWrite: workspace.requiresWriteApproval
      ? (targetPath) => snapshotWorkspaceFile(join(config.homeDir, 'snapshots', task.id, runId), targetPath)
      : undefined,
    runCommand: workspace.authorizeToolWorkspace ? async (input) => {
      const root = workspace.authorizeToolWorkspace!();
      if (!checkRunning()) throw new HttpError(409, 'run_changed', 'The Run is stopping.');
      const effectivePolicy = approvalPolicy === 'read_only' || readPolicy() === 'read_only' ? 'read_only'
        : approvalPolicy === 'workspace_auto' && readPolicy() === 'workspace_auto' ? 'workspace_auto' : 'ask';
      const decision = decideCommandExecution({
        classification: classifyCommand(input.command), policy: effectivePolicy,
        tainted: Boolean(ops.getKv<ExternalMcpTaint>(taintKey)), nonGitWorkspace: Boolean(workspace.requiresWriteApproval),
      });
      if (decision === 'deny') throw new HttpError(403, 'command_read_only', '当前为只读权限，仅允许只读命令。');
      if (decision === 'approve') {
        const extra = workspace.requiresWriteApproval ? '非 Git 目录命令需人工确认。' : ops.getKv<ExternalMcpTaint>(taintKey) ? '该事项含外部污点，命令需人工确认。' : undefined;
        parkRunCommand(params.approvals.ledger, task, runId, { ...input, cwd: root }, params.approvals.stop, extra);
        return { parked: true, message: '该命令正在等待用户批准。' };
      }
      return runControlledCommand({ cwd: root, command: input.command, timeoutSeconds: input.timeoutSeconds });
    } : undefined,
    requiresReview: () => Boolean(ops.getKv<ExternalMcpTaint>(taintKey)),
    parkEdit: (operation) => {
      const source = ops.getKv<ExternalMcpTaint>(taintKey);
      const reason = source?.serverId === 'attachment' && source.tool === 'read_attachment' ? '该事项已读取用户发送的图片。'
        : source ? `该事项已读取外部工具 ${source.serverId}__${source.tool}。`
          : workspace.requiresWriteApproval ? '非 Git 目录写入需经确认，修改或删除前将自动备份原文件快照。' : undefined;
      parkWorkspaceEdit(params.approvals.ledger, task, runId, operation, params.approvals.stop, reason);
    },
    abortPark: () => params.approvals.stop('无法保存审批。该轮已停止，待审批操作未执行。'),
    limits,
  }) : undefined;
  const decorate = task.projectId && config.piRpcBinary ? await enableProjectCheck({
    config, ops, taskId: task.id, runId, projectId: task.projectId,
    readOnlyWorkspaceUnchanged: () => {
      if (approvalPolicy !== 'read_only' && readPolicy() !== 'read_only') return;
      return !workspace.branchName || Boolean(workspace.baseHead
        && workspace.authorizeToolWorkspace && isUnchangedProjectTree(workspace.authorizeToolWorkspace, workspace.baseHead));
    },
    authorize: () => {
      const project = scope?.authorize();
      if (!project?.canEdit) throw new Error('项目检查需要有效的受管 Git 工作区和允许检查的执行权限。');
      return project.root;
    },
    commandApproval: projectCommandControl(params.approvals.ledger, task, runId, () => noteWorkspaceStopped(ops, runId)),
    mayAutoRunAdditional: () => approvalPolicy === 'workspace_auto' && readPolicy() === 'workspace_auto' && !ops.getKv(taintKey),
    revokeTools: () => bridge?.revokeCapability(runId),
    publishProgress: params.publishProgress,
    skipForBudget: (summary) => Boolean(budget.steps > 0 && budget.steps >= budget.warningAt && parseWorkerBudgetProgress(summary, true)),
  }) : undefined;
  if (!checkRunning()) throw new HttpError(409, 'run_changed', 'The current Run is stopping.');
  const reminderOutcome = applyReminderTicket(ops, params.approvals.ledger.tasks, task, runId, canWrite, workspace.project);
  if (reminderOutcome) params.approvals.ledger.sse.broadcast({ type: 'inbox_updated' });
  const editOutcome = reminderOutcome
    ?? (ops.getKv(runCommandTicketKey(runId)) ? await applyRunCommandTicket(ops, params.approvals.ledger.tasks, task, runId, workspace.authorizeToolWorkspace && scope ? () => scope.authorize() : undefined) : undefined)
    ?? applyWorkspaceEditTicket(
    ops, params.approvals.ledger.tasks, task, runId, workspace.authorizeToolWorkspace ? scope : undefined, workspace.authorizeLegacyTicketRoot,
    config.piRpcBinary ? (operation) => {
      requireSkillWrite();
      reserveToolStep(ops, budget, limits);
      return installSkill(config.homeDir, operation, requireSkillWrite);
    } : undefined,
  );
  const skills = config.piRpcBinary && scope ? {
    home: config.homeDir, snapshot: snapshotSkills(config.homeDir), canDraft: canDraftSkill,
    park: (operation: Parameters<typeof installSkill>[1]) => {
      requireSkillWrite();
      parkWorkspaceEdit(params.approvals.ledger, task, runId, operation, params.approvals.stop, '该 Skill 将用于后续事项。');
    },
  } : undefined;
  const memory = config.piRpcBinary && params.memoryService ? createWorkerMemoryTools({
    memory: params.memoryService, ops, tasks: params.approvals.ledger.tasks, projects: params.projects, task, runId, canPropose: canWrite,
    readTelegram: params.readTelegram,
  }) : undefined;
  const workspaceTools: WorkspaceToolScope | undefined = scope && { ...scope, skills, memory, reminders: skills && { canDraft: canWrite,
    park: (proposal) => parkReminder(params.approvals.ledger, task, runId, proposal, params.approvals.stop, params.readTelegram?.()) } };
  const skillRuntime = skills && {
    files: skills.snapshot, allowProposals: skills.canDraft(), receipt: (callId: string) => bridge?.getWorkspaceToolReceipt(runId, callId),
  };
  const askClarification = config.piRpcBinary && bridge ? (input: WorkerQuestion) => {
    if (!checkRunning()) throw new HttpError(409, 'run_changed', 'The current Run is stopping.');
    return parkWorkerClarification(params.approvals.ledger, task.id, runId, input, params.approvals.stop);
  } : undefined;
  return { approvalPolicy, workspaceTools, skillRuntime, attachmentTools, externalMcp, askClarification, decorate, editOutcome };
}
