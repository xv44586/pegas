import type { ExternalMcpReceipt } from '../mcp/external-mcp-run.js';
import type { ConfirmedExternalWrite } from '../mcp/external-write-approval.js';
import type { AttachmentCatalogItem, AttachmentToolReceipt } from '../bridge/attachment-tools.js';
import type { WorkspaceToolReceipt } from '../bridge/workspace-tools.js';
import type { SkillSnapshot } from '../domain/skill-store.js';
import type { ApprovalActionKind, ArtifactKind, BudgetProgress, ContextBreakdown, DecisionContext, ExecutorId, ToolCategory, ToolStructuredResult, WorkerProfileId } from '@pegas/contracts';

export interface AssembledContext {
  userPreferences: string;
  projectSummary: string | null;
  nativeInstructionHints: string[];
  secondaryReadOnlyPaths: string[];
  taskBrief: string;
  attachmentCatalog?: AttachmentCatalogItem[];
  attachments: Array<{ path: string; mimeType: string; originalName: string }>;
  upstreamDeliveries: Array<{ taskId: string; title: string; summary: string; artifactPaths: string[] }>;
  tokenBreakdown: ContextBreakdown;
  sections?: {
    systemPrompt: string;
    manualAndPinned: string;
    toolsAndMcp: string;
    projectInstructions?: string;
    taskAndHistory: string;
  };
}

export interface ExecutorLlmBinding {
  protocol: 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';
  providerName: string;
  baseUrl: string;
  apiKey: string;
  authMode?: 'bearer' | 'x-api-key' | 'x-goog-api-key' | 'none';
  customHeaders?: Record<string, string>;
  model: string;
  visionEnabled?: boolean;
  providerId?: string;
}

export interface ExecutionRequest {
  runId: string;
  taskId: string | null;
  workerProfile?: WorkerProfileId;
  // The legacy Desk runner still supplies the standard marker.
  executionMode?: 'standard';
  workingDirectory: string;
  executorStateDir?: string;
  llmBinding?: ExecutorLlmBinding;
  approvalPolicy?: 'read_only' | 'ask' | 'workspace_auto';
  grantedDirs?: string[];
  allocatedPorts: { api: number; web: number };
  capabilityFilePath: string;
  context: AssembledContext;
  resumeSessionRef: string | null;
  allowedConnectionIds: string[];
  managedToolsPath: string;
  attachmentToolReceipt?: (callId: string) => AttachmentToolReceipt | undefined;
  externalMcpReceipt?: (callId: string) => ExternalMcpReceipt | undefined;
  resumeExternalWrite?: (signal: AbortSignal) => Promise<ConfirmedExternalWrite>;
  memoryTools?: { canPropose: boolean; hasProject: boolean; receipt: (callId: string) => WorkspaceToolReceipt | undefined };
  workspaceToolReceipt?: (callId: string) => WorkspaceToolReceipt | undefined;
  skills?: { files: SkillSnapshot[]; allowProposals: boolean; receipt: (callId: string) => WorkspaceToolReceipt | undefined };
  workspaceAliases?: string[];
  steeringEvidence?: boolean;
  canAskClarification?: boolean;
  budgetLimits: { maxUsd: number; maxToolSteps: number };
}

export type ExecutorEvent =
  | { type: 'session_bound'; sessionRef: string }
  | { type: 'text_delta'; text: string; committed?: true; truncated?: true }
  | { type: 'progress_note'; text: string }
  | { type: 'budget_progress'; progress: BudgetProgress }
  | { type: 'tool_start'; callId: string; toolName: string; category?: ToolCategory; argsPreview: string; executorEnvelope?: true }
  | {
      type: 'tool_end';
      callId: string;
      ok: boolean;
      exitCode?: number;
      category?: ToolCategory;
      resultSummary?: string;
      structured?: ToolStructuredResult;
      outputPreview: string;
    }
  | {
      type: 'usage';
      provider: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      estimatedCostUsd?: number;
    }
  | { type: 'approval_needed'; approvalId: string; actionKind: ApprovalActionKind; summary: string; payloadPreview: string; decisionContext?: DecisionContext }
  | { type: 'artifact_produced'; kind: ArtifactKind; title: string; filePath: string; mimeType: string }
  | { type: 'project_check_preview' }
  | { type: 'steer_deferred'; eventIds: string[] }
  | { type: 'completed'; summary: string }
  | { type: 'failed'; error: string };

export interface ExecutorHandle {
  readonly pgid: number | null;
  readonly requiresStopConfirmation?: true;
  compact?(checkpoint: string): Promise<void>;
  events(): AsyncIterable<ExecutorEvent>;
  steer(instruction: string, eventId?: string): Promise<void>;
  resolveApproval(approvalId: string, decision: 'approved' | 'rejected', note?: string): Promise<void>;
  cancel(): Promise<void>;
}

export class SteerUnavailableError extends Error {}

export interface ExecutorAdapter {
  readonly id: ExecutorId;
  readonly supportsNativeToolSearch?: boolean;
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
  startRun(request: ExecutionRequest): Promise<ExecutorHandle>;
}
