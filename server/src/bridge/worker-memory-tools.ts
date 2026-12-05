import { randomUUID } from 'node:crypto';
import { MemoryScopeSchema, type Task } from '@pegas/contracts';
import { z } from 'zod';
import { telegramAccount, telegramTaskAccount } from '../channels/telegram/account.js';
import { HttpError } from '../domain/errors.js';
import type { MemoryService } from '../domain/memory-service.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import type { StoredTelegramSettings } from '../domain/settings-service.js';
import { taskExternalTaintKey, type ExternalMcpTaint } from '../mcp/external-mcp-run.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TelegramHistoryScope } from '../storage/repositories/task-history-queries.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

const callId = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const query = z.string().trim().min(1).max(160);
const limit = 5;
const masker = new PrivacyMasker();
export const workerMemoryToolSchema = z.object({
  callId,
  tool: z.literal('pegas_memory'),
  args: z.discriminatedUnion('operation', [
    z.object({ operation: z.literal('search_memory'), query }).strict(),
    z.object({ operation: z.literal('search_tasks'), query: query.optional() }).strict(),
    z.object({
      operation: z.literal('propose_memory'),
      content: z.string().trim().min(1).max(1_200),
      category: z.enum(['preference', 'decision', 'fact', 'pitfall']),
      scope: MemoryScopeSchema.optional(),
      until: z.string().trim().min(1).max(48).optional(),
    }).strict(),
  ]),
}).strict();
export type WorkerMemoryToolInput = z.infer<typeof workerMemoryToolSchema>;

export interface WorkerMemoryTools {
  run: (input: WorkerMemoryToolInput) => object;
  canPropose: () => boolean;
}

function safePreview(text: string, size: number): string {
  const clean = masker.mask(text);
  return clean.length > size ? clean.slice(0, size) + '…' : clean;
}

type TelegramSettings = Pick<StoredTelegramSettings, 'enabled' | 'botToken' | 'allowedUserId'>;

function telegramHistoryScope(
  tasks: TaskRepository, ops: OpsRepository, taskId: string, runId: string, readTelegram?: () => TelegramSettings | undefined,
): TelegramHistoryScope | null {
  const changed = () => new HttpError(403, 'memory_telegram_scope_changed', '无法确认当前 Telegram 账号的历史事项权限。');
  const runOrigin = tasks.findRunOrigin(runId);
  if (runOrigin && runOrigin.taskId !== taskId) throw changed();
  if (runOrigin?.sourceChannel === 'web') return null;

  const origin = runOrigin ?? tasks.findTaskOriginMessage(taskId);
  const bound = telegramTaskAccount(ops, taskId);
  const comesFromTelegram = origin?.sourceChannel === 'telegram';
  if (!comesFromTelegram && (!bound || bound === 'desktop-only')) return null;

  const settings = readTelegram?.();
  const ownerId = Number(settings?.allowedUserId);
  if (!settings?.enabled || !settings.botToken || !Number.isSafeInteger(ownerId) || ownerId <= 0) throw changed();
  const account = telegramAccount(settings.botToken, ownerId);
  if (bound && bound !== account) throw changed();
  if (comesFromTelegram) {
    const identity = (runOrigin ?? tasks.getTimelineEventById(origin.id))?.externalMessageId;
    const parsed = /^tg:([1-9][0-9]*):([a-f0-9]{64}):[1-9][0-9]*$/.exec(identity ?? '');
    if (parsed?.[1] !== String(ownerId) || parsed?.[2] !== account) throw changed();
  }
  return { ownerId, account };
}

export function createWorkerMemoryTools(params: {
  memory: MemoryService; ops: OpsRepository; tasks: TaskRepository; projects: ProjectRepository;
  runId: string; task: Task; canPropose: () => boolean; readTelegram?: () => TelegramSettings | undefined;
}): WorkerMemoryTools {
  const { memory, ops, tasks, projects, task, runId, canPropose } = params;
  const taintKey = taskExternalTaintKey(task.id);
  const activeProject = () => {
    const project = task.projectId ? projects.getById(task.projectId) : null;
    return project && !project.archivedAt ? project.id : null;
  };
  const taint = (tool: WorkerMemoryToolInput['args']['operation']) => {
    if (!ops.getKv<ExternalMcpTaint>(taintKey)) ops.setKv(taintKey, { serverId: 'memory', tool });
  };
  return {
    canPropose,
    run(input) {
      const projectId = activeProject();
      const args = input.args;
      if (args.operation === 'search_memory') {
        const matches = memory.searchActive(args.query, projectId, limit);
        if (matches.some((item) => item.sourceType === 'external_obs')) taint(args.operation);
        return { items: matches.map(({ scope, category, sourceType, content }) => ({
          scope, category, sourceType, content: safePreview(content, 850),
        })) };
      }
      if (args.operation === 'search_tasks') {
        const viewer = telegramHistoryScope(tasks, ops, task.id, runId, params.readTelegram);
        const items = projectId ? tasks.listCompletedTaskSummaries(projectId, args.query ?? '', limit, viewer) : [];
        if (items.length) taint(args.operation);
        return { items: items.map(({ id, title, summary, finishedAt }) => ({
          id, title: safePreview(title, 160), summary: safePreview(summary, 850), finishedAt,
        })) };
      }
      if (!canPropose()) throw new HttpError(403, 'memory_read_only', '当前权限不允许提出记忆候选。');
      const scope = args.scope ?? (task.projectId ? 'project' : 'user');
      if (scope === 'project' && !projectId) throw new HttpError(403, 'memory_project_unavailable', '当前事项没有可用的项目记忆。');
      const sourceType = ops.getKv<ExternalMcpTaint>(taintKey) ? 'external_obs' : 'model_inferred';
      const id = `mem-${randomUUID()}`;
      const now = new Date().toISOString();
      return ops.inTransaction(() => {
        const sourceEventIds = tasks.listTimelineEvents(20, task.id)
          .filter((event) => event.kind === 'user_message' && event.runId === runId)
          .map((event) => event.id);
        const result = memory.proposeCandidate({
          id, scope, projectId: scope === 'project' ? projectId : null, tier: sourceType === 'external_obs' ? 'archive' : 'pinned',
          content: args.content, category: args.category, sourceTaskId: task.id, sourceEventIds,
          sourceType, status: 'candidate', supersededBy: null, lastRecalledAt: null,
          createdAt: now, updatedAt: now, until: args.until,
        });
        if (!result.accepted) throw new HttpError(400, 'memory_candidate_rejected', '该记忆草稿未通过安全、有效期或重复检查。');
        ops.appendAudit({ taskId: task.id, runId, entryType: 'memory_proposed', summary: '记忆候选待用户确认。',
          detail: { memoryId: id, scope, sourceType, sourceEventIds } });
        return { id, requiresConfirmation: true };
      });
    },
  };
}
