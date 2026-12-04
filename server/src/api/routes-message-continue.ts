import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { DeliveryIntent, Project, Task, TimelineEvent } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import type { RouterTrace } from '../domain/router-service.js';
import { resolveContinueTransition, taskReadbackScope } from '../domain/task-transition.js';
import { findProjectByPath, extractExistingDirFromText } from './routes-messages-helpers.js';
import { recordAssistantReply } from './routes-message-replies.js';
import { assertCurrentTarget, readTaskResult } from './routes-v3-message.js';
import { handleRunningTaskContinue } from './routes-message-followups.js';
import type { ServerDeps } from './server.js';
import type { UploadedAttachment } from './upload-and-telegram.js';

export interface ContinueMessageContext {
  deps: ServerDeps;
  res: ServerResponse;
  sourceChannel: TimelineEvent['sourceChannel'];
  externalMessageId?: string | null;
  expectedRunId?: string | null;
  now: string;
  text: string;
  rawText: string;
  candidate: boolean;
  deliveryIntent: DeliveryIntent;
  attachments: UploadedAttachment[];
  activeProjects: Project[];
  recordIncoming: (event: TimelineEvent, task?: Task) => void;
}

export async function executeMessageContinuation(
  context: ContinueMessageContext, target: Task, selectedSubAction: string, instruction: string, trace: RouterTrace,
): Promise<void> {
  const { deps, res, sourceChannel, externalMessageId, expectedRunId, now, text, rawText,
    candidate, deliveryIntent, attachments, activeProjects, recordIncoming } = context;
  const finalTrace: RouterTrace = { ...trace, finalAction: 'continue_task' };
  const recordContinue = (derived?: Task, extraMeta?: Record<string, unknown>) => {
    const eventId = `ev-${randomUUID().slice(0, 8)}`;
    recordIncoming({
    id: eventId, taskId: derived?.id ?? target.id,
    runId: null, sourceChannel, externalMessageId: externalMessageId ?? null,
    kind: 'user_message', content: text, steerConsumedByRunId: null,
    metadata: { routerTrace: finalTrace, routedTo: 'continue_task', taskOrigin: Boolean(derived), attachments, ...(extraMeta ?? {}) },
    createdAt: now,
    }, derived);
    return eventId;
  };

  if (candidate) assertCurrentTarget(target, expectedRunId);
  const readback = candidate && !attachments.length ? taskReadbackScope(rawText, [target.title]) : null;
  if (readback) {
    finalTrace.finalAction = 'task_readback';
    const originEventId = recordContinue(undefined, { routedTo: 'task_readback' });
    const reply = readTaskResult(deps, target, readback);
    const replyEventId = recordAssistantReply(deps, sourceChannel, finalTrace, text, reply, target.id, { replyToEventId: originEventId });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'task', continued: false, reply, task: target, originEventId, replyEventId, routerTrace: finalTrace }));
    return;
  }
  const transition = candidate ? resolveContinueTransition(target, deliveryIntent, {
    hasAttachments: attachments.length > 0, hasLiveHandle: Boolean(deps.runManager?.hasActiveHandle(target.id)),
  }) : null;
  const subAction = transition === 'append_queued' ? 'append_running' : transition === 'supersede_rerun' ? 'supersede_and_rerun'
    : transition === 'spawn_derived_task' ? 'spawn_followup_task' : transition ?? selectedSubAction;
  if (transition === 'require_clarification_reply') {
    throw new HttpError(409, 'clarification_reply_required', '请从该事项的澄清卡回复。');
  }
  if (target.status === 'waiting_approval' || target.status === 'waiting_continue') {
    const originEventId = recordContinue();
    const reply = target.status === 'waiting_approval'
      ? '这个任务正在等待审批。请先在审批卡上选择批准或拒绝，再继续发送任务指令。'
      : '这个任务因预算上限暂停。请先在待继续卡上接受部分结果、缩小范围或追加步数。';
    const replyEventId = `ev-${randomUUID().slice(0, 8)}`;
    deps.tasks.insertTimelineEvent({
      id: replyEventId, taskId: target.id, runId: target.activeRunId, sourceChannel,
      externalMessageId: null, kind: 'assistant_reply', content: reply,
      steerConsumedByRunId: null, metadata: { sourceUserText: text, routedTo: 'paused_task_guard' }, createdAt: new Date().toISOString(),
    });
    deps.sse.broadcast({ type: 'timeline_updated', eventId: replyEventId, taskId: target.id });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'task', continued: false, task: target, reply, originEventId, replyEventId, routerTrace: finalTrace }));
    return;
  }

  // 1. Currently live running task -> supersede, append (queue for next run), or steer with auto-drain fallback
  if (target.status === 'queued' || (target.status === 'running' && (candidate || deps.runManager?.hasActiveHandle(target.id)))) {
    const effectiveSubAction = attachments.length > 0 && subAction !== 'supersede_and_rerun' ? 'append_running' : subAction;
    await handleRunningTaskContinue({ deps, res, target, subAction: effectiveSubAction, instruction, finalTrace, attachments: attachments.length > 0 ? attachments : undefined, recordContinue });
    return;
  }

  // 2. Merged task or explicit spawn_followup_task -> create derived task linked via upstreamTaskIds
  if (subAction === 'spawn_followup_task' || Boolean(target.mergedAt)) {
    const configuredExec = deps.settings?.getStored().defaultExecutor ?? 'builtin';
    const available = deps.executors.listIds();
    const execId = available.includes(configuredExec) ? configuredExec : (available.includes('builtin') ? 'builtin' : (available[0] ?? 'mock'));
    const newTaskId = `task-${randomUUID().slice(0, 8)}`;
    const newRunId = `run-${randomUUID().slice(0, 8)}`;
    const suppliedDir = candidate ? null : extractExistingDirFromText(rawText);
    const matchedByPath = suppliedDir ? findProjectByPath(suppliedDir, activeProjects) : null;
    const baseTitle = target.title.replace(/(?:\s*·\s*续)+$/g, '').trim() || target.title;
    const derived: Task = {
      id: newTaskId,
      projectId: matchedByPath?.id ?? target.projectId,
      title: `${baseTitle.slice(0, 42)} · 续`,
      intent: text,
      clarifiedGoal: `${target.clarifiedGoal ?? target.intent}\n\n[后续跟进] ${instruction}`,
      workspaceMode: suppliedDir && !matchedByPath ? { kind: 'directory', targetPath: suppliedDir } : target.workspaceMode,
      workerProfile: target.workerProfile,
      executionMode: target.executionMode,
      executorId: execId,
      status: 'running',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [target.id],
      activeRunId: newRunId,
      createdAt: now,
      updatedAt: now,
    };
    const originEventId = recordContinue(derived);
    deps.sse.broadcast({ type: 'task_updated', taskId: newTaskId, status: 'running' });
    if (deps.runManager) void deps.runManager.startRun(derived, newRunId, undefined, attachments);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'task', continued: true, task: derived, reply: null, originEventId, routerTrace: finalTrace }));
    return;
  }

  // 3. Reopen unmerged completed / failed / cancelled / clarifying / parked task in-place
  const originEventId = recordContinue();
  const suppliedDir = candidate ? null : extractExistingDirFromText(rawText);
  if (suppliedDir) {
    const matchedByPath = findProjectByPath(suppliedDir, activeProjects);
    if (matchedByPath) {
      deps.tasks.updateTaskWorkspace(target.id, { projectId: matchedByPath.id, workspaceMode: { kind: 'none' } });
    } else {
      deps.tasks.updateTaskWorkspace(target.id, { workspaceMode: { kind: 'directory', targetPath: suppliedDir } });
    }
  }
  const newRunId = `run-${randomUUID().slice(0, 8)}`;
  deps.tasks.incrementReopened(target.id, newRunId);
  const updated = deps.tasks.getTask(target.id)!;
  deps.sse.broadcast({ type: 'task_updated', taskId: target.id, status: 'running' });
  if (deps.runManager) {
    void deps.runManager.startRun(updated, newRunId, instruction, attachments, 'human', {
      parentRunId: target.activeRunId,
      triggerKind: 'rework_child',
      triggerInstruction: instruction,
    });
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ route: 'task', continued: true, task: updated, reply: null, originEventId, routerTrace: finalTrace }));
}
