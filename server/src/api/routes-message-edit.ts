import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Task } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import { assertTaskUnaccepted } from '../storage/repositories/task-delivery-acceptance.js';
import { recordAssistantReply } from './routes-message-replies.js';
import { assertTaskTransitionAllowed } from '../domain/task-transition.js';
import type { ServerDeps } from './server.js';

export async function handleEditMessage(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>,
  eventId: string,
): Promise<void> {
  const body = (await readJson(req)) as { text?: string };
  const text = (body.text ?? '').trim();
  if (!text) throw new HttpError(400, 'validation_error', '编辑后的消息内容不能为空。');

  const original = deps.tasks.getTimelineEventById(eventId);
  if (!original) throw new HttpError(404, 'not_found', '找不到对应的消息。');
  if (original.kind !== 'user_message') {
    throw new HttpError(400, 'invalid_edit_target', '仅支持编辑用户发送的消息。');
  }

  const origMeta = (original.metadata ?? {}) as Record<string, unknown>;
  if (deps.config.piRpcBinary && (origMeta.approvalRedirectForRunId || origMeta.workerClarificationQuestionId)) {
    throw new HttpError(409, 'bound_decision_edit_unavailable', '这条消息已绑定事项决策。请发送一条新消息。');
  }
  if (deps.config.piRpcBinary && (origMeta.routedTo === 'routing_answer' || (origMeta.routingClarificationId && !original.taskId))) {
    throw new HttpError(409, 'clarification_edit_unavailable', '这条消息已绑定路由澄清。请从原澄清卡选择归属。');
  }
  const editGroupId = typeof origMeta.editGroupId === 'string' ? origMeta.editGroupId : original.id;
  const prevVersion = typeof origMeta.editVersion === 'number' ? origMeta.editVersion : 1;
  const nextVersion = prevVersion + 1;
  const newEventId = `ev-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();

  // Case A: Pure chat message (taskId === null) -> local versioned replacement
  if (!original.taskId) {
    const oldReply = deps.tasks.findReplyForUserEvent(original.id, original.createdAt);
    deps.tx.run(() => {
      deps.tasks.markTimelineEventSuperseded(original.id, newEventId);
      deps.tasks.insertTimelineEvent({
        id: newEventId, taskId: null, runId: null, sourceChannel: original.sourceChannel,
        externalMessageId: null, kind: 'user_message', content: text, steerConsumedByRunId: null,
        metadata: { ...origMeta, editGroupId, editVersion: nextVersion, editedFromEventId: original.id, supersededByEventId: undefined },
        createdAt: now,
      });
    });
    deps.sse.broadcast({ type: 'timeline_updated', eventId: newEventId, taskId: null });

    const activeChat = deps.settings?.getActiveProvider('chat');
    let replyText = '请先前往「模型与设置」页面配置大模型 Base URL、API Key 与模型名称，保存后即可直接对话。';
    if (deps.settings && activeChat && (activeChat.profile.apiKey || activeChat.profile.baseUrl.includes('127.0.0.1') || activeChat.profile.baseUrl.includes('localhost'))) {
      try {
        const prior = deps.tasks.listTimelineEvents(14)
          .filter((e) => !e.taskId && e.id !== newEventId && !e.metadata?.supersededByEventId && (e.kind === 'user_message' || e.kind === 'assistant_reply'))
          .slice(-8)
          .map((e) => ({ role: (e.kind === 'user_message' ? 'user' : 'assistant') as 'user' | 'assistant', content: e.content.slice(0, 600) }));
        const completion = await deps.settings.completeChatWithFallback([
          { role: 'system', content: 'You are Pegas, a concise personal AI assistant. Reply in the user language.' },
          ...prior,
          { role: 'user', content: text },
        ]);
        replyText = completion.content || '(empty response)';
        deps.ops?.recordUsage({
          source: 'chat', projectId: null, taskId: null, runId: null, executorId: null,
          provider: completion.provider, model: completion.model,
          inputTokens: completion.inputTokens, outputTokens: completion.outputTokens,
          cacheReadTokens: completion.cacheReadTokens, cacheWriteTokens: 0,
          estimatedCostUsd: completion.estimatedCostUsd,
        });
      } catch (err) {
        replyText = `模型调用失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const replyEventId = recordAssistantReply(deps, original.sourceChannel, null, text, replyText, null, {
      replyToEventId: newEventId, editGroupId, editVersion: nextVersion,
    });
    if (oldReply) deps.tasks.markTimelineEventSuperseded(oldReply.id, replyEventId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'chat', eventId: newEventId, replyEventId, reply: replyText, editGroupId, editVersion: nextVersion }));
    return;
  }

  // Case B & C: Message bound to a Task
  const task = deps.tasks.getTask(original.taskId);
  if (!task) throw new HttpError(404, 'not_found', '关联的任务不存在。');

  // Case C: Merged task -> spawn a derived follow-up Task instead of mutating merged history
  if (task.mergedAt) {
    const newTaskId = `task-${randomUUID().slice(0, 8)}`;
    const newRunId = `run-${randomUUID().slice(0, 8)}`;
    const derived: Task = {
      id: newTaskId, projectId: task.projectId, title: text.slice(0, 60),
      intent: text, clarifiedGoal: text, workspaceMode: task.workspaceMode,
      workerProfile: task.workerProfile, executionMode: task.executionMode,
      executorId: task.executorId, status: 'running', mergedAt: null,
      reopenedCount: 0, upstreamTaskIds: [task.id], activeRunId: newRunId,
      createdAt: now, updatedAt: now,
    };
    deps.tx.run(() => {
      deps.tasks.insertTask(derived);
      deps.tasks.insertTimelineEvent({
        id: newEventId, taskId: newTaskId, runId: null, sourceChannel: original.sourceChannel,
        externalMessageId: null, kind: 'user_message', content: text, steerConsumedByRunId: null,
        metadata: { taskOrigin: true, editedFromEventId: original.id, derivedFromTaskId: task.id },
        createdAt: now,
      });
    });
    deps.sse.broadcast({ type: 'timeline_updated', eventId: newEventId, taskId: newTaskId });
    deps.sse.broadcast({ type: 'task_updated', taskId: newTaskId, status: 'running' });
    if (deps.runManager) {
      void deps.runManager.startRun(derived, newRunId, undefined, undefined, 'human', {
        parentRunId: null, triggerKind: 'initial', triggerInstruction: text,
      });
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'task', derived: true, task: derived, runId: newRunId, eventId: newEventId }));
    return;
  }

  // Case B: Unmerged task -> guard paused states, supersede running run, and launch edit_origin sibling Run
  assertTaskTransitionAllowed(task, 'edit');
  if (task.status === 'running' && deps.runManager) {
    await deps.runManager.cancel(task.id, 'superseded');
  }

  const newRunId = `run-${randomUUID().slice(0, 8)}`;
  deps.tx.run(() => {
    if (deps.config.piRpcBinary) assertTaskUnaccepted(deps.tasks.getTask(task.id));
    deps.tasks.markTimelineEventSuperseded(original.id, newEventId);
    deps.tasks.updateTaskGoal(task.id, text);
    deps.tasks.incrementReopened(task.id, newRunId);
    deps.tasks.insertTimelineEvent({
      id: newEventId, taskId: task.id, runId: null, sourceChannel: original.sourceChannel,
      externalMessageId: null, kind: 'user_message', content: text, steerConsumedByRunId: null,
      metadata: { ...origMeta, taskOrigin: true, editGroupId, editVersion: nextVersion, editedFromEventId: original.id, triggeredRunId: newRunId, supersededByEventId: undefined },
      createdAt: now,
    });
  });
  const updated = deps.tasks.getTask(task.id)!;
  deps.sse.broadcast({ type: 'timeline_updated', eventId: newEventId, taskId: task.id });
  deps.sse.broadcast({ type: 'task_updated', taskId: task.id, status: 'running' });
  if (deps.runManager) {
    void deps.runManager.startRun(updated, newRunId, undefined, undefined, 'human', {
      parentRunId: null, triggerKind: 'edit_origin', triggerInstruction: text,
    });
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ route: 'task', derived: false, task: updated, runId: newRunId, eventId: newEventId, editGroupId, editVersion: nextVersion }));
}
