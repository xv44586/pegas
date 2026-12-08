import { z } from 'zod';
import { DecisionContextSchema } from './watchdog.js';

export const ExecutorIdSchema = z.string().min(1);
export type ExecutorId = z.infer<typeof ExecutorIdSchema>;

export const WorkerProfileIdSchema = z.string().min(1);
export type WorkerProfileId = z.infer<typeof WorkerProfileIdSchema>;

// Historical Task and Run metadata. New execution uses standard mode.
export const ExecutionModeSchema = z.enum(['standard', 'team']);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const MergePolicySchema = z.enum(['manual', 'auto_on_green']);
export type MergePolicy = z.infer<typeof MergePolicySchema>;

export const SourceChannelSchema = z.enum(['web', 'telegram', 'scheduler']);
export type SourceChannel = z.infer<typeof SourceChannelSchema>;

export const ProjectWorkspaceRefSchema = z.object({
  alias: z.string().min(1),
  path: z.string().min(1),
  isPrimary: z.boolean(),
});
export type ProjectWorkspaceRef = z.infer<typeof ProjectWorkspaceRefSchema>;

export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120),
  description: z.string().default(''),
  workspacePaths: z.array(ProjectWorkspaceRefSchema).default([]),
  worktreeBootstrapCmd: z.string().nullable().default(null),
  defaultExecutor: ExecutorIdSchema,
  mergePolicy: MergePolicySchema.default('manual'),
  allowedConnectionIds: z.array(z.string()).default([]),
  archivedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const WorkspaceModeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('git_worktree'), repoPath: z.string().min(1), baseBranch: z.string().default('main') }),
  z.object({ kind: z.literal('directory'), targetPath: z.string().min(1) }),
  z.object({ kind: z.literal('none') }),
]);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

export const TaskStatusSchema = z.enum([
  'clarifying',
  'queued',
  'running',
  'waiting_approval',
  'waiting_continue',
  'completed',
  'failed',
  'cancelled',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().nullable(),
  title: z.string().min(1).max(160),
  intent: z.string().min(1),
  clarifiedGoal: z.string().nullable(),
  workspaceMode: WorkspaceModeSchema,
  workerProfile: WorkerProfileIdSchema.default('general'),
  executionMode: ExecutionModeSchema.default('standard'),
  executorId: ExecutorIdSchema,
  status: TaskStatusSchema,
  mergedAt: z.string().nullable(),
  uiArchivedAt: z.string().nullable().optional(),
  reopenedCount: z.number().int().nonnegative(),
  upstreamTaskIds: z.array(z.string()),
  activeRunId: z.string().nullable(),
  activeTurnId: z.string().optional(),
  interruptedRunId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof TaskSchema>;

export const RunStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'superseded',
  'cancelled',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunTriggerKindSchema = z.enum([
  'initial',
  'retry_sibling',
  'rework_child',
  'resume_child',
  'edit_origin',
]);
export type RunTriggerKind = z.infer<typeof RunTriggerKindSchema>;

export const RunSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().nullable(),
  executorId: ExecutorIdSchema,
  executionMode: ExecutionModeSchema.default('standard'),
  status: RunStatusSchema,
  turnId: z.string().nullable().optional(),
  parentRunId: z.string().nullable().optional(),
  triggerKind: RunTriggerKindSchema.optional(),
  triggerInstruction: z.string().nullable().optional(),
  pgid: z.number().int().nullable(),
  leaseExpiresAt: z.string().nullable(),
  branchName: z.string().nullable(),
  worktreePath: z.string().nullable(),
  worktreeCleanedAt: z.string().nullable(),
  executorSessionRef: z.string().nullable(),
  contextSnapshotPath: z.string().nullable(),
  summary: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type Run = z.infer<typeof RunSchema>;

export const TimelineEventKindSchema = z.enum([
  'user_message',
  'assistant_reply',
  'clarification_question',
  'task_card',
  'run_started',
  'run_failed',
  'budget_progress',
  'approval_request',
  'approval_resolved',
  'delivery_card',
  'project_reassigned',
  'auto_guard_circuit',
]);
export type TimelineEventKind = z.infer<typeof TimelineEventKindSchema>;

export const TimelineEventMetadataSchema = z.object({
  followUpMode: z.enum(['steer', 'append', 'supersede']).or(z.string()).optional(),
  followUpStatus: z
    .enum(['queued', 'steered', 'cancelled', 'consumed_by_next_run', 'consumed_by_steer', 'superseded'])
    .or(z.string())
    .optional(),
  queuedForAfterRunId: z.string().nullable().optional(),
  editGroupId: z.string().nullable().optional(),
  routedTo: z.string().optional(),
  supersededByEventId: z.string().nullable().optional(),
  replyToEventId: z.string().nullable().optional(),
  taskOrigin: z.boolean().optional(),
}).passthrough();
export type TimelineEventMetadata = z.infer<typeof TimelineEventMetadataSchema>;

export const TimelineEventSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  turnId: z.string().nullable().optional(),
  sourceChannel: SourceChannelSchema,
  externalMessageId: z.string().nullable(),
  kind: TimelineEventKindSchema,
  content: z.string(),
  steerConsumedByRunId: z.string().nullable(),
  metadata: TimelineEventMetadataSchema.default({}),
  createdAt: z.string(),
});
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;

export const ApprovalActionKindSchema = z.enum([
  'git_merge',
  'git_push',
  'external_send',
  'destructive_fs',
  'install_capability',
  'connect_account',
  'escalate_to_team',
  'budget_override',
  'system_change',
  'human_intervention',
]);
export type ApprovalActionKind = z.infer<typeof ApprovalActionKindSchema>;

export const ApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalRequestSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  runId: z.string().min(1),
  actionKind: ApprovalActionKindSchema,
  summary: z.string(),
  payloadPreview: z.string(),
  payloadDigest: z.string().optional(),
  approvalLockMissing: z.literal(true).optional(),
  status: ApprovalStatusSchema,
  resolutionNote: z.string().nullable().default(null),
  consumedByRunId: z.string().nullable().default(null),
  resolvedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  decisionContext: DecisionContextSchema.optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export type ResolvedApproval = Pick<ApprovalRequest, 'id' | 'runId' | 'summary' | 'resolutionNote' | 'resolvedAt'>
  & { status: Exclude<ApprovalStatus, 'pending'> };

export const ArtifactDirectionSchema = z.enum(['inbound', 'outbound']);
export const ArtifactKindSchema = z.enum([
  'screenshot',
  'diff',
  'test_output',
  'file',
  'report',
  'audio',
  'image',
  'diagram',
  'video',
  'doc_diff',
  'project',
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ProjectArtifactInputSchema = z.object({
  path: z.string().trim().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/),
  title: z.string().trim().min(1).max(160).optional(),
}).strict();
export type ProjectArtifactInput = z.infer<typeof ProjectArtifactInputSchema>;

export const ProjectArtifactMetadataSchema = z.object({
  source: z.enum(['delivery', 'backfill']),
  branch: z.string().nullable(),
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(),
});
export type ProjectArtifactMetadata = z.infer<typeof ProjectArtifactMetadataSchema>;
