import type { ProjectArtifactMetadata, ResolvedApproval, Run, Task, TimelineEvent } from '@pegas/contracts';

export interface TaskArtifactDiffPayload {
  ownedSnapshot?: true;
  branch?: string;
  worktreePath?: string;
  baseRef?: string;
  headRef?: string;
  commits: string[];
  files: Array<{ path: string; add: number; del: number }>;
  lines: string[];
  truncated: boolean;
}

export interface TaskArtifactPayload {
  id: string;
  runId?: string | null;
  kind: string;
  title: string;
  filePath: string;
  mimeType: string;
  createdAt: string;
  diff?: TaskArtifactDiffPayload;
  diffDeferred?: true;
  project?: ProjectArtifactMetadata;
}

export function hasDiffPreview(artifact: TaskArtifactPayload): boolean {
  return artifact.kind === 'diff' && Boolean(artifact.diff || artifact.diffDeferred);
}

export interface ExternalWriteReceipt { runId: string; tool: string; result: string }

export interface TaskDetailPayload {
  task: Task;
  acceptanceRunId?: string | null;
  currentDelivery?: { id: string; runId: string } | null;
  previousDelivery?: { id: string; runId: string } | null;
  retryRunId?: string | null;
  cuaReview?: { runId: string; reviewed: boolean };
  cuaSetup?: { runId: string };
  externalWriteReview?: { runId: string; tool: string; destination: string };
  externalWriteReceipt?: ExternalWriteReceipt;
  approvalHistory?: ResolvedApproval[];
  pendingWorkerQuestion?: TimelineEvent | null;
  runs: Run[];
  events: TimelineEvent[];
  hasMoreEvents?: boolean;
  oldestEventAt?: string | null;
  oldestEventId?: string | null;
  artifacts: TaskArtifactPayload[];
  audit: Array<{ id: number; runId: string; entryType: string; summary: string; detailJson?: string; createdAt: string; externalWriteReceipt?: ExternalWriteReceipt }>;
  contextSnapshot?: {
    userPreferences?: string;
    projectSummary?: string | null;
    nativeInstructionHints?: string[];
    taskBrief?: string;
    sections?: { systemPrompt: string; manualAndPinned: string; toolsAndMcp: string; projectInstructions?: string; taskAndHistory: string };
    tokenBreakdown?: { systemPrompt?: number; manualAndPinned?: number; toolsAndMcp?: number; projectInstructions?: number; taskAndHistory?: number; toolResults?: number; userPreferences: number; projectSummary: number; taskBrief: number; upstreamDeliveries: number; total: number; windowSize?: number; compactAtTokens?: number; source?: 'counted' | 'estimated' };
  } | null;
}

export type TaskDeliveryPayload = Pick<TimelineEvent, 'id' | 'taskId' | 'runId' | 'content'> & { partial: boolean };
