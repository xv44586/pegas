import { readEventFrames, type ChatReplyStreamEvent, type CuaSetupStatus } from '@pegas/contracts';
import type {
  BudgetDecision,
  DecisionContext,
  InboxStateAction,
  MemoryItem,
  ObserveAuditLog,
  OutboxMessageRecord,
  Project,
  RoleProfileSummaryV25,
  RunFeedback,
  RunFeedbackReason,
  RunFeedbackSummary,
  RoutingClarificationChoice,
  Task,
  TaskLivenessSnapshot,
  TimelineEvent,
  WorkerSlotStatus,
} from '@pegas/contracts';
import { ApiError } from './api-error.js';
import type { MessageRoutingOptions, RoutedMessageReceipt, UploadedAttachment } from './message-types.js';

import type { TaskArtifactDiffPayload, TaskArtifactPayload, TaskDeliveryPayload, TaskDetailPayload } from './task-types.js';

export { ApiError } from './api-error.js';
export type { UploadedAttachment } from './message-types.js';
export type { TaskArtifactDiffPayload, TaskArtifactPayload, TaskDetailPayload } from './task-types.js';

const TOKEN_KEY = 'pegas_api_token';

export type LlmProtocol = 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';
export type LlmAuthMode = 'bearer' | 'x-api-key' | 'x-goog-api-key' | 'none';
export type ApprovalPolicy = 'read_only' | 'ask' | 'workspace_auto';

export interface EmergencyStatus {
  phase: 'running' | 'stopping' | 'stopped' | 'stop_failed';
  message: string;
  cuaOccupied: boolean;
}

export interface PublicTelegramSettings {
  enabled: boolean;
  hasBotToken: boolean;
  botTokenMasked: string;
  allowedUserId: string;
  proxyUrl?: string;
  apiBaseUrl?: string;
  notifyBriefing: boolean;
  notifyApproval: boolean;
  notifyDelivery: boolean;
}

export interface PublicProviderProfile {
  id: string;
  name: string;
  protocol: LlmProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  authMode?: LlmAuthMode;
  customHeaders?: Record<string, string>;
  defaultModel: string;
  visionModel?: string | null;
  models: string[];
  enabled: boolean;
}

export interface PublicRuntimeSettings {
  provider: string;
  protocol: LlmProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  model: string;
  routerModel: string;
  defaultExecutor: string;
  approvalPolicy: ApprovalPolicy;
  providers: PublicProviderProfile[];
  activeChatProviderId: string;
  activeRouterProviderId: string;
  fallbackProviderId: string | null;
}

export interface ProviderTestDraft {
  providerId?: string;
  protocol?: LlmProtocol;
  baseUrl?: string;
  apiKey?: string;
  authMode?: LlmAuthMode;
  customHeaders?: Record<string, string>;
  model?: string;
}

export interface ExecutorHealthItem {
  id: string;
  ok: boolean;
  detail?: string;
}

export interface PendingApprovalItem {
  id: string;
  taskId: string;
  runId?: string | null;
  actionKind: string;
  summary: string;
  payloadPreview: string;
  decisionContext?: DecisionContext;
  payloadDigest?: string;
  approvalLockMissing?: true;
  taintSource?: { serverId: string; tool: string };
  operationTool?: 'edit_file' | 'propose_skill' | null;
  createdAt?: string;
}

export interface DailyBriefingPayload {
  generatedAt: string;
  yesterdaySpendUsd: number;
  waitingCount: number;
  runningCount: number;
  byProject: Array<{ project: Project; running: Task[]; waiting: Task[]; completedRecent: Task[] }>;
  feedbackSummary?: RunFeedbackSummary;
  harnessFeedback?: { markdown: string; recentDown: RunFeedback[] };
}

export interface UsageBreakdownRow {
  key: string;
  label: string;
  projectName: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface PegasDesktopBridge {
  isDesktop?: boolean;
  nativeApprovalNotifications?: boolean;
  platform?: string;
  setupDoctor?: { status: () => Promise<CuaSetupStatus>; grant: () => Promise<CuaSetupStatus> };
  apiBaseUrl?: string;
  apiToken?: string;
  notify?: (title: string, body: string) => void;
  onSystemResume?: (cb: () => void) => (() => void) | void;
}

export function getDesktopBridge(): PegasDesktopBridge | undefined {
  return typeof window !== 'undefined' ? (window as unknown as { pegasDesktop?: PegasDesktopBridge }).pegasDesktop : undefined;
}

export function getApiBaseUrl(): string {
  return (getDesktopBridge()?.apiBaseUrl ?? '').replace(/\/+$/, '');
}

export function getApiToken(): string {
  return getDesktopBridge()?.apiToken || localStorage.getItem(TOKEN_KEY) || (import.meta.env.VITE_PEGAS_API_TOKEN as string | undefined) || '';
}

export function setApiToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token.trim());
}

async function apiRequest(path: string, init?: RequestInit): Promise<Response> {
  const token = getApiToken();
  const res = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let cause: unknown;
    try { cause = JSON.parse(text); } catch { /* Plain text response. */ }
    const rec = cause && typeof cause === 'object' ? (cause as Record<string, unknown>) : null;
    const code = typeof rec?.code === 'string' ? rec.code : (typeof rec?.error === 'string' ? rec.error : undefined);
    throw new ApiError(res.status, `HTTP ${res.status}: ${text || res.statusText}`, { code, cause });
  }
  return res;
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  return (await apiRequest(path, init)).json() as Promise<T>;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export const pegasApi = {
  getEmergencyStatus: (signal: AbortSignal) => apiFetch<EmergencyStatus>('/v1/ops/emergency-stop', { signal }),
  emergencyStop: () => apiFetch<EmergencyStatus>('/v1/ops/emergency-stop', { method: 'POST', signal: AbortSignal.timeout(4000) }),
  healthz: () => apiFetch<{ ok: boolean; schemaVersion: number; executorHealthy: boolean; draining: boolean }>('/healthz'),
  getSettings: () => apiFetch<{ settings: PublicRuntimeSettings; executors: ExecutorHealthItem[]; routingV3?: boolean }>('/v1/settings'),
  updateSettings: (patch: Record<string, unknown>) =>
    apiFetch<{ settings: PublicRuntimeSettings }>('/v1/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  getTelegramSettings: () => apiFetch<{ telegram: PublicTelegramSettings }>('/v1/settings/telegram'),
  updateTelegramSettings: (patch: Record<string, unknown>) =>
    apiFetch<{ telegram: PublicTelegramSettings }>('/v1/settings/telegram', { method: 'PUT', body: JSON.stringify(patch) }),
  testTelegramSettings: (draft?: { botToken?: string; allowedUserId?: string; proxyUrl?: string; apiBaseUrl?: string }) =>
    apiFetch<{ ok: boolean; detail: string }>('/v1/settings/telegram/test', { method: 'POST', body: JSON.stringify(draft ?? {}) }),
  uploadAttachment: async (file: File): Promise<{ attachment: UploadedAttachment }> => {
    const base64 = await readFileAsBase64(file);
    return apiFetch<{ attachment: UploadedAttachment }>('/v1/uploads', {
      method: 'POST',
      body: JSON.stringify({ filename: file.name, mimeType: file.type || 'application/octet-stream', base64 }),
    });
  },
  testLlm: (draft?: ProviderTestDraft) =>
    apiFetch<{ ok: boolean; latencyMs: number; protocol: LlmProtocol; resolvedUrl: string; model: string; reply?: string; error?: string }>(
      '/v1/settings/test-llm', { method: 'POST', body: JSON.stringify(draft ?? {}) },
    ),
  fetchModels: (draft?: ProviderTestDraft) =>
    apiFetch<{ ok: boolean; models: string[]; resolvedUrl: string; error?: string }>(
      '/v1/settings/fetch-models', { method: 'POST', body: JSON.stringify(draft ?? {}) },
    ),
  listTimeline: (opts?: { limit?: number; before?: string; beforeId?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.limit) qs.set('limit', String(opts.limit));
    if (opts?.before) qs.set('before', opts.before);
    if (opts?.beforeId) qs.set('beforeId', opts.beforeId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ events: TimelineEvent[]; hasMore?: boolean; oldestAt?: string | null; oldestId?: string | null }>(`/v1/timeline${suffix}`);
  },
  sendMessage: async (
    text: string,
    mode: 'auto' | 'chat' | 'task' = 'auto',
    attachments?: Array<Pick<UploadedAttachment, 'id'>>,
    routing?: MessageRoutingOptions,
    onDelta?: (text: string) => void,
  ): Promise<RoutedMessageReceipt> => {
    const response = await apiRequest('/v1/messages', {
      method: 'POST',
      ...(onDelta ? { headers: { accept: 'text/event-stream' } } : {}),
      body: JSON.stringify({ text, mode, attachments: attachments ?? [], ...routing }),
    });
    if (!response.headers.get('content-type')?.startsWith('text/event-stream')) return response.json();
    if (response.body) {
      for await (const { data } of readEventFrames(response.body)) {
        const event = JSON.parse(data) as ChatReplyStreamEvent<RoutedMessageReceipt>;
        if (event.type === 'delta') onDelta?.(event.text);
        if (event.type === 'done') return event.receipt;
        if (event.type === 'error') throw new ApiError(409, event.message, { code: event.code });
      }
    }
    throw new Error('连接中断，暂未收到最终回执。');
  },
  answerRoutingClarification: (clarificationId: string, clientMessageId: string, choice: RoutingClarificationChoice) =>
    apiFetch<RoutedMessageReceipt>(
      `/v1/messages/clarifications/${encodeURIComponent(clarificationId)}/resolve`,
      { method: 'POST', body: JSON.stringify({ clientMessageId, choice }) },
    ),
  confirmApprovalRedirect: (eventId: string) => apiFetch<{ task: Task; resumedRunId: string }>(
    `/v1/messages/approval-redirects/${encodeURIComponent(eventId)}/resolve`, { method: 'POST', body: '{}' },
  ),
  answerWorkerClarification: (id: string, body: { text: string; clientMessageId: string; attachments: Array<{ id: string }> }) =>
    apiFetch<{ task: Task; resumedRunId: string }>(`/v1/messages/worker-clarifications/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify(body) }),
  editMessage: (eventId: string, text: string) =>
    apiFetch<{ route: 'chat' | 'task'; eventId: string; replyEventId?: string; reply?: string; task?: Task; runId?: string; derived?: boolean }>(`/v1/messages/${encodeURIComponent(eventId)}/edit`, {
      method: 'POST', body: JSON.stringify({ text }),
    }),
  listProjects: () => apiFetch<{ projects: Project[] }>('/v1/projects'),
  upsertProject: (project: Project) => apiFetch<{ project: Project }>('/v1/projects', { method: 'POST', body: JSON.stringify(project) }),
  archiveProject: (id: string) => apiFetch<{ ok: boolean; archivedId: string }>(`/v1/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listTasks: () => apiFetch<{ tasks: Task[] }>('/v1/tasks'),
  readDeliveryFile: async (eventId: string, path: string, signal?: AbortSignal) =>
    (await apiRequest(`/v1/deliveries/${encodeURIComponent(eventId)}/file?${new URLSearchParams({ path })}`, { signal })).text(),
  getTaskDelivery: (taskId: string, eventId: string, signal?: AbortSignal) =>
    apiFetch<TaskDeliveryPayload>(
      `/v1/tasks/${encodeURIComponent(taskId)}/deliveries/${encodeURIComponent(eventId)}`, { signal }),
  getTaskDetail: (id: string, signal?: AbortSignal) => apiFetch<TaskDetailPayload>(`/v1/tasks/${encodeURIComponent(id)}`, { signal }),
  getTaskFocus: (id: string, signal?: AbortSignal) =>
    apiFetch<TaskDetailPayload>(`/v1/tasks/${encodeURIComponent(id)}?view=focus`, { signal }),
  getTaskDiff: (taskId: string, artifactId: string, signal: AbortSignal) =>
    apiFetch<{ id: string; diff: TaskArtifactDiffPayload }>(
      `/v1/tasks/${encodeURIComponent(taskId)}/diffs/${encodeURIComponent(artifactId)}`, { signal }),
  getTaskChanges: (taskId: string, signal: AbortSignal) =>
    apiFetch<{ artifacts: TaskArtifactPayload[] }>(`/v1/tasks/${encodeURIComponent(taskId)}/changes`, { signal }),
  listTaskEvents: (id: string, opts?: { limit?: number; before?: string; beforeId?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.limit) qs.set('limit', String(opts.limit));
    if (opts?.before) qs.set('before', opts.before);
    if (opts?.beforeId) qs.set('beforeId', opts.beforeId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ events: TimelineEvent[]; hasMore: boolean; oldestAt: string | null; oldestId: string | null }>(`/v1/tasks/${encodeURIComponent(id)}/events${suffix}`);
  },
  setTaskArchived: (id: string, archived: boolean, legacyMigration = false) =>
    apiFetch<{ ok: boolean; task: Task }>(`/v1/tasks/${encodeURIComponent(id)}/archive`, { method: 'POST', body: JSON.stringify({ archived, legacyMigration }) }),
  projectArtifactPath: (taskId: string) => `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/project`,
  registerProjectArtifact: (taskId: string, path: string) =>
    apiFetch<{ artifact: TaskArtifactPayload }>(pegasApi.projectArtifactPath(taskId), { method: 'POST', body: JSON.stringify({ path }) }),
  steerTask: (id: string, instruction: string, mode?: 'append' | 'steer' | 'supersede', expectedRunId?: string | null) =>
    apiFetch<{ ok: boolean; steered?: boolean; queued?: boolean; mode?: string }>(`/v1/tasks/${encodeURIComponent(id)}/steer`, {
      method: 'POST',
      body: JSON.stringify({ instruction, ...(mode ? { mode } : {}), ...(expectedRunId !== undefined ? { expectedRunId } : {}) }),
    }),
  resolveFollowUp: (taskId: string, eventId: string, action: 'cancel' | 'supersede_now' | 'switch_to_append') =>
    apiFetch<{ ok: boolean; status?: string; runId?: string | null }>(`/v1/tasks/${encodeURIComponent(taskId)}/followups/${encodeURIComponent(eventId)}`, { method: 'POST', body: JSON.stringify({ action }) }),
  cancelTask: (id: string, clarificationRunId?: string) =>
    apiFetch<{ ok: boolean }>(`/v1/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify({ clarificationRunId }) }),
  confirmCuaReview: (id: string, runId: string) =>
    apiFetch<{ ok: boolean }>(`/v1/tasks/${encodeURIComponent(id)}/cua-reviewed`, { method: 'POST', body: JSON.stringify({ runId }) }),
  confirmExternalWriteReview: (id: string, runId: string) =>
    apiFetch<{ ok: boolean }>(`/v1/tasks/${encodeURIComponent(id)}/mcp-write-reviewed`, { method: 'POST', body: JSON.stringify({ runId }) }),
  reopenTask: (
    id: string,
    instruction?: string,
    executorId?: string,
    expectedFailedRunId?: string,
    opts?: { mode?: 'retry_sibling' | 'rework_child'; baseRunId?: string; requireRoutedReplay?: boolean },
  ) =>
    apiFetch<{ ok: boolean; task: Task; runId: string }>(`/v1/tasks/${encodeURIComponent(id)}/reopen`, {
      method: 'POST', body: JSON.stringify({ instruction, executorId, expectedFailedRunId, ...opts }),
    }),
  acceptTaskDelivery: (id: string, expectedRunId?: string) =>
    apiFetch<{ ok: boolean; acceptedAt?: string; runId?: string }>(`/v1/tasks/${encodeURIComponent(id)}/merge`, {
      method: 'POST', body: JSON.stringify({ expectedRunId }),
    }).catch((error: unknown) => {
      const body = error instanceof ApiError ? error.cause : null;
      const message = body && typeof body === 'object' && 'message' in body && typeof body.message === 'string'
        ? body.message : '验收失败，请刷新后重试。';
      throw new Error(message, { cause: error });
    }),
  listApprovals: () => apiFetch<{ approvals: PendingApprovalItem[] }>('/v1/approvals'),
  resolveBudget: (id: string, decision: BudgetDecision) =>
    apiFetch<{ resumedRunId: string | null }>(`/v1/approvals/${encodeURIComponent(id)}/budget`, { method: 'POST', body: JSON.stringify(decision) }),
  resolveApproval: (id: string, decision: 'approved' | 'rejected', note?: string, expectedPayloadDigest?: string) =>
    apiFetch<{ ok?: boolean }>(`/v1/approvals/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ decision, note, ...(expectedPayloadDigest ? { expectedPayloadDigest } : {}) }),
    }),
  listMemories: (opts?: string | { projectId?: string; status?: string }) => {
    const params = new URLSearchParams();
    if (typeof opts === 'string' && opts) params.set('projectId', opts);
    else if (opts && typeof opts === 'object') {
      if (opts.projectId) params.set('projectId', opts.projectId);
      if (opts.status) params.set('status', opts.status);
    }
    const qs = params.toString();
    return apiFetch<{ items: MemoryItem[] }>(qs ? `/v1/memories?${qs}` : '/v1/memories');
  },
  addMemory: (content: string, scope: 'user' | 'project' = 'user', projectId?: string, until?: string) =>
    apiFetch<{ item: MemoryItem }>('/v1/memories', {
      method: 'POST', body: JSON.stringify({ content, scope, projectId, ...(until ? { until } : {}) }),
    }),
  deleteMemory: (id: string) => apiFetch<{ ok: boolean }>(`/v1/memories/${id}`, { method: 'DELETE' }),
  getLiveReport: () => apiFetch<{ generatedAt: string; activeCount: number; pendingApprovalCount: number; activeTasks: Task[]; recentTasks: Task[]; pendingApprovals: PendingApprovalItem[] }>('/v1/report'),
  getBriefing: () => apiFetch<{ briefing: DailyBriefingPayload }>('/v1/briefing'),
  getUsage: (days: number, dim: 'project' | 'model' | 'source' | 'executor') =>
    apiFetch<{ rows: UsageBreakdownRow[] }>(`/v1/usage?days=${days}&dim=${dim}`),
  search: (q: string) => apiFetch<{ hits: Array<{ kind: string; id: string; snippet: string }> }>(`/v1/search?q=${encodeURIComponent(q)}`),
  listCapabilities: () => apiFetch<{ items: Array<{ name: string; status: string; path: string | null }> }>('/v1/capabilities'),
  listDesks: () => apiFetch<{ desks: Array<Record<string, unknown>> }>('/v1/desks'),
  createDesk: (input: Record<string, unknown>) => apiFetch<{ desk: Record<string, unknown> }>('/v1/desks', { method: 'POST', body: JSON.stringify(input) }),
  updateDesk: (id: string, patch: Record<string, unknown>) => apiFetch<{ desk: Record<string, unknown> }>(`/v1/desks/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
  deleteDesk: (id: string) => apiFetch<{ ok: boolean }>(`/v1/desks/${id}`, { method: 'DELETE' }),
  triggerDesk: (id: string, force = true) => apiFetch<{ ok: boolean; triggered: number; observed?: number; reason?: string }>(`/v1/desks/${id}/trigger`, { method: 'POST', body: JSON.stringify({ force }) }),
  promoteDesk: (id: string, subdir: string) => apiFetch<{ task: Task }>(`/v1/desks/${id}/promote`, { method: 'POST', body: JSON.stringify({ subdir }) }),
  listProfiles: () => apiFetch<{ profiles: RoleProfileSummaryV25[] }>('/v1/profiles'),
  updateProfile: (id: string, content: string) =>
    apiFetch<{ profile: RoleProfileSummaryV25 }>(`/v1/profiles/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ content }) }),
  resolveProfileDefault: (id: string, action: 'keep_user' | 'adopt_default') =>
    apiFetch<{ profile: RoleProfileSummaryV25 }>(`/v1/profiles/${encodeURIComponent(id)}/resolve-default`, { method: 'POST', body: JSON.stringify({ action }) }),
  getWorkerSlots: () => apiFetch<{ slots: WorkerSlotStatus }>('/v1/ops/slots'),
  getInbox: (limit = 150) => apiFetch<{ items: OutboxMessageRecord[]; unreadCount: number }>(`/v1/inbox?limit=${limit}`),
  updateInboxState: (action: InboxStateAction, ids: string[] = []) =>
    apiFetch<{ ok: boolean; updated: number; unreadCount: number }>('/v1/inbox/state', { method: 'POST', body: JSON.stringify({ action, ids }) }),
  listObserveLogs: (sourceKind?: 'schedule' | 'desk' | 'webhook') =>
    apiFetch<{ logs: ObserveAuditLog[] }>(sourceKind ? `/v1/ops/observe-logs?sourceKind=${encodeURIComponent(sourceKind)}` : '/v1/ops/observe-logs'),
  handbackTask: (id: string, message: string, reason: string) =>
    apiFetch<{ ok: boolean; result: unknown }>(`/v1/tasks/${encodeURIComponent(id)}/handback`, { method: 'POST', body: JSON.stringify({ message, reason }) }),
  probeTask: (id: string) =>
    apiFetch<{ ok: boolean; snapshot: TaskLivenessSnapshot | null; status?: string }>(`/v1/tasks/${encodeURIComponent(id)}/probe`, { method: 'POST', body: '{}' }),
  getOpsLiveness: () => apiFetch<{ snapshots: TaskLivenessSnapshot[]; checkedAt: string }>('/v1/ops/liveness'),
  submitRunFeedback: (
    runId: string,
    input: { rating: 'up' | 'down'; reasons?: RunFeedbackReason[]; note?: string; taskId?: string | null; eventId?: string | null },
  ) =>
    apiFetch<{ ok: boolean; feedback: RunFeedback }>(`/v1/runs/${encodeURIComponent(runId)}/feedback`, { method: 'POST', body: JSON.stringify(input) }),
  listOpsFeedback: (opts?: { rating?: 'up' | 'down'; taskId?: string; limit?: number }) => {
    const params = new URLSearchParams();
    if (opts?.rating) params.set('rating', opts.rating);
    if (opts?.taskId) params.set('taskId', opts.taskId);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return apiFetch<{ items: RunFeedback[]; summary: RunFeedbackSummary }>(qs ? `/v1/ops/feedback?${qs}` : '/v1/ops/feedback');
  },
  listTaskFeedback: (taskId: string) =>
    apiFetch<{ items: RunFeedback[] }>(`/v1/tasks/${encodeURIComponent(taskId)}/feedback`),
};
