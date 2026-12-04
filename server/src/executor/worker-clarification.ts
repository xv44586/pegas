import { randomUUID } from 'node:crypto';
import { WorkerClarificationSchema, type Task, type TimelineEvent, type WorkerQuestion } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import { workspaceSelectionDigest } from '../domain/workspace-selection.js';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import { writeProgressCheckpoint } from '../domain/progress-checkpoint.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

interface Stores {
  tasks: TaskRepository;
  projects: ProjectRepository;
  ops: OpsRepository;
  sse: SseHub;
  artifactsDir: string;
  alwaysOn?: AlwaysOnRepository;
}

const masker = new PrivacyMasker();
const idPrefix = 'clarify:';
export const workerQuestionKey = (runId: string) => `${idPrefix}${runId}`;

export function readWorkerClarification(event: TimelineEvent | null) {
  if (event?.kind !== 'clarification_question' || !event.taskId || !event.runId || event.id !== workerQuestionKey(event.runId)) return null;
  const state = WorkerClarificationSchema.safeParse(event.metadata.workerClarification);
  return state.success ? { event, taskId: event.taskId, runId: event.runId, ...state.data } : null;
}

export function currentWorkerQuestion(tasks: TaskRepository, task: Task): TimelineEvent | null {
  if (task.status !== 'clarifying' || !task.activeRunId) return null;
  const question = readWorkerClarification(tasks.getTimelineEventById(workerQuestionKey(task.activeRunId)));
  return question?.taskId === task.id && !question.resolution ? question.event : null;
}

export function parkWorkerClarification(
  { tasks, projects, ops, sse, artifactsDir, alwaysOn }: Stores, taskId: string, runId: string, input: WorkerQuestion, stop: (failure?: string) => void,
): { ok: true; parked: true; message: string } {
  const eventId = workerQuestionKey(runId);
  const createdAt = new Date().toISOString();
  let checkpoint: Parameters<typeof writeProgressCheckpoint>[1];
  try {
    checkpoint = ops.inTransaction(() => {
      const task = tasks.getTask(taskId);
      const run = tasks.getRun(runId);
      if (task?.activeRunId !== runId || task.status !== 'running' || run?.taskId !== taskId || run.status !== 'running') {
        throw new HttpError(409, 'clarification_run_changed', '当前执行轮次已变化。');
      }
      const question = masker.mask(input.question);
      const reason = masker.mask(input.reason);
      const origin = tasks.findRunOrigin(runId) ?? tasks.findTaskOriginMessage(task.id);
      const completedSteps = tasks.listAuditByTask(task.id, 30).filter((entry) => entry.runId === runId && entry.entryType === 'tool_call')
        .reverse().slice(-12).map((entry) => masker.mask(entry.summary));
      const project = task.projectId ? projects.getById(task.projectId) : null;
      const snapshot = { completedSteps, executorSessionRef: run.executorSessionRef };
      if (!tasks.finishRun(runId, 'waiting_approval', question, null)
        || !tasks.updateTaskStatusIfActiveRun(task.id, 'clarifying', runId)
        || !tasks.insertTimelineEvent({
          id: eventId, taskId, runId, turnId: run.turnId ?? runId, sourceChannel: 'web', externalMessageId: null,
          kind: 'clarification_question', content: question, steerConsumedByRunId: null, createdAt,
          metadata: { workerClarification: { reason, originEventId: origin?.id ?? null, projectId: task.projectId, workspaceDigest: workspaceSelectionDigest(task, project) } },
        })) throw new Error('Unable to commit clarification.');
      ops.appendAudit({ taskId, runId, entryType: 'worker_clarification', summary: question, detail: { eventId, reason, ...snapshot } });
      alwaysOn?.enqueueOutbox({
        targetChannel: 'all', priority: 'urgent', kind: 'clarification_question', taskId, runId, timelineEventId: eventId,
        dedupeKey: eventId, summaryText: `「${masker.mask(task.title)}」等你回复\n${question}`,
        payload: { title: task.title, markdown: question, actions: [] },
      });
      return { taskId, runId, executorId: run.executorId, status: 'parked_for_clarification', ...snapshot,
        remainingSteps: [], keyDecisions: [], blockedReason: question, pendingApprovalId: null, updatedAt: createdAt };
    });
  } catch (error) {
    if (!(error instanceof HttpError)) stop('无法保存 Worker 澄清，已停止该轮。');
    throw error;
  }
  stop();
  try {
    writeProgressCheckpoint(artifactsDir, checkpoint);
  } catch {
    // The question and checkpoint are already available in SQLite.
  }
  sse.broadcast({ type: 'task_updated', taskId, status: 'clarifying' });
  sse.broadcast({ type: 'timeline_updated', taskId, eventId });
  return { ok: true, parked: true, message: '已暂停并等待用户答复。' };
}
