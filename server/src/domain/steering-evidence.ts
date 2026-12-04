import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SseHub } from '../api/sse-hub.js';
import { SessionPrivacyRedactor } from '../llm/privacy-redact.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { HttpError } from './errors.js';
import { PrivacyMasker } from './privacy-masker.js';

export const steerFrame = /^\[\[pegas-steer-v1:([a-zA-Z0-9_-]{1,100}):(ev-[a-zA-Z0-9_-]{1,100})\]\]\n/u;
export const steerDigest = (text: string) => createHash('sha256').update(text).digest('hex');
const masker = new PrivacyMasker();
export const sanitizeSteerText = (text: string) => masker.mask(new SessionPrivacyRedactor().redact(text));

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const messages = z.array(z.object({
  runId: identifier, eventId: identifier, digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()).max(500);
const observation = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('request'), batch: identifier, messages }).strict(),
  z.object({ phase: z.literal('history'), messages }).strict(),
  z.object({ phase: z.literal('response'), batch: identifier, eventIds: z.array(identifier).max(500) }).strict(),
]);

interface Ledger { tasks: TaskRepository; ops: OpsRepository; sse: SseHub }
interface Scope { taskId: string; runId: string }

export function observeSteering(ledger: Ledger, scope: Scope, input: unknown): { admitted: string[]; observed: string[] } {
  const parsed = observation.safeParse(input);
  if (!parsed.success) throw new HttpError(400, 'invalid_steer_observation', 'Invalid steering observation.');
  const note = parsed.data;
  const { tasks, ops } = ledger;
  const changed = new Set<string>();
  const findEvent = (id: string) => {
    const event = tasks.getTimelineEventById(id);
    return event?.taskId === scope.taskId && event.kind === 'user_message' ? event : null;
  };
  const result = ops.inTransaction(() => {
    const admitted = new Set<string>();
    const observed = new Set<string>();
    if (note.phase !== 'response') {
      for (const message of note.messages) {
        const event = findEvent(message.eventId);
        if (!event || event.metadata.v3SteerDigest !== message.digest || event.metadata.queuedForAfterRunId !== message.runId) continue;
        if (event.steerConsumedByRunId === message.runId && event.metadata.v3SteerStatus === 'applied') {
          admitted.add(event.id);
          continue;
        }
        if (note.phase === 'history' || message.runId !== scope.runId || event.steerConsumedByRunId
          || !['dispatching', 'accepted', 'requesting'].includes(String(event.metadata.v3SteerStatus))) continue;
        tasks.updateTimelineEventMetadata(event.id, { v3SteerStatus: 'requesting', v3SteerBatch: note.batch });
        admitted.add(event.id);
        observed.add(event.id);
      }
    } else {
      for (const id of new Set(note.eventIds)) {
        const event = findEvent(id);
        if (!event || event.metadata.queuedForAfterRunId !== scope.runId || event.metadata.v3SteerBatch !== note.batch
          || event.metadata.v3SteerStatus !== 'requesting' || event.steerConsumedByRunId) continue;
        tasks.updateTimelineEventMetadata(id, {
          v3SteerStatus: 'applied', v3SteerBatch: null, followUpStatus: 'consumed_by_steer', steered: true,
        }, scope.runId);
        changed.add(id);
        recordSteerDisposition(tasks, event.metadata, '插话已应用', changed);
      }
    }
    return { admitted: [...admitted], observed: [...observed] };
  });
  for (const eventId of changed) ledger.sse.broadcast({ type: 'timeline_updated', eventId, taskId: scope.taskId });
  return result;
}

function recordSteerDisposition(tasks: TaskRepository, metadata: Record<string, unknown>, disposition: string, changed: Set<string>): void {
  const id = metadata.routingClarificationId;
  const prompt = typeof id === 'string' ? tasks.getTimelineEventById(id) : null;
  const state = prompt?.metadata.routingClarification as Record<string, unknown> | undefined;
  if (!prompt || state?.status !== 'consumed') return;
  tasks.updateTimelineEventMetadata(prompt.id, { routingClarification: { ...state, disposition } });
  changed.add(prompt.id);
}

export function queuedAppendsForTurn(tasks: TaskRepository, { taskId, runId }: Scope) {
  const turnId = tasks.getRun(runId)?.turnId ?? runId;
  return tasks.listPendingFollowUps(taskId, true).filter(({ metadata }) => {
    const parent = metadata.queuedForAfterRunId;
    return metadata.followUpMode === 'append' && !metadata.followUpNeedsReview && typeof parent === 'string'
      && (tasks.getRun(parent)?.turnId ?? parent) === turnId;
  });
}

export function carryQueuedSteering(tasks: TaskRepository, scope: Scope, retryRunId: string): void {
  for (const event of queuedAppendsForTurn(tasks, scope)) {
    tasks.updateTimelineEventMetadata(event.id, { queuedForAfterRunId: retryRunId });
  }
}

export function flagReplacedSteering(tasks: TaskRepository, scope: Scope): string[] {
  const changed = new Set<string>();
  for (const event of queuedAppendsForTurn(tasks, scope)) {
    tasks.updateTimelineEventMetadata(event.id, { followUpNeedsReview: true });
    changed.add(event.id);
    recordSteerDisposition(tasks, event.metadata, '旧轮已替换，跟进待处理', changed);
  }
  return [...changed];
}

export function finishSteering(ledger: Ledger, scope: Scope, notSent: string[] = []): void {
  const { tasks, ops } = ledger;
  const explicit = new Set(notSent);
  const changed = new Set<string>();
  ops.inTransaction(() => {
    for (const event of tasks.listPendingFollowUps(scope.taskId)) {
      const status = event.metadata.v3SteerStatus;
      if (event.metadata.queuedForAfterRunId !== scope.runId || !['dispatching', 'accepted', 'requesting'].includes(String(status))) continue;
      const queued = explicit.has(event.id) && status !== 'requesting';
      tasks.updateTimelineEventMetadata(event.id, queued
        ? { v3SteerStatus: null, followUpMode: 'append', followUpStatus: 'queued', steered: false }
        : { v3SteerStatus: 'unknown', v3SteerBatch: null });
      changed.add(event.id);
      recordSteerDisposition(tasks, event.metadata, queued ? '已排队' : '插话送达待确认', changed);
    }
  });
  for (const eventId of changed) ledger.sse.broadcast({ type: 'timeline_updated', eventId, taskId: scope.taskId });
}
