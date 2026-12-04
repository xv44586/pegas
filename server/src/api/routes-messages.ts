import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import { runStage0Router, taskReferencesInText, type Stage0Result } from '../domain/router.js';
import type { PureRouterService, RouterTrace } from '../domain/router-service.js';
import {
  ACTIONABLE_RE,
  enrichReferentialGoal,
  extractExistingDirFromText,
  findProjectByPath,
  findRecentDeliveryTask,
  findRecentUnmergedDeliveryTask,
  FOLLOWUP_HINT_RE,
  needsConversationContext,
  REFERENTIAL_FOLLOWUP_RE,
} from './routes-messages-helpers.js';
import type { ServerDeps } from './server.js';
import type { UploadedAttachment } from './upload-and-telegram.js';
import { handleRunningTaskContinue, loadMessageRoutingSnapshot } from './routes-message-followups.js';
import { executeMetaDecision } from './routes-message-meta.js';
import { recordAssistantReply } from './routes-message-replies.js';

export async function handlePostMessage(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>,
  getRouterService: () => PureRouterService | null,
): Promise<void> {
  const body = (await readJson(req)) as {
    text?: string;
    mode?: 'auto' | 'chat' | 'task';
    taskId?: string | null;
    replyToTaskId?: string | null;
    sourceChannel?: 'web' | 'telegram';
    externalMessageId?: string | null;
    dedupeKey?: string | null;
    attachments?: UploadedAttachment[];
  };
  const sourceChannel = body.sourceChannel ?? 'web';
  const attachments = Array.isArray(body.attachments) ? body.attachments : [];
  const rawText = (body.text ?? '').trim();
  if (!rawText && attachments.length === 0) throw new HttpError(400, 'validation_error', 'Message text or attachment is required.');
  const attNote = attachments.length > 0 ? `\n[附件] ${attachments.map((a) => `${a.originalName} (${a.path})`).join(', ')}` : '';
  const text = (rawText || `请处理我上传的附件：${attachments.map((a) => a.originalName).join(', ')}`) + attNote;
  if (sourceChannel === 'telegram' && body.externalMessageId) {
    const existing = deps.tasks.findTimelineEventByExternalMessage('telegram', body.externalMessageId);
    if (existing) {
      const task = existing.taskId ? deps.tasks.getTask(existing.taskId) : null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ route: task ? 'task' : 'chat', continued: false, task, reply: '这条 Telegram 消息已处理。' }));
      return;
    }
  }

  const now = new Date().toISOString();
  const nowMs = Date.parse(now);
  const recordIncoming = (event: TimelineEvent, task?: Task) => {
    deps.tx.run(() => {
      if (task) deps.tasks.insertTask(task);
      deps.tasks.insertTimelineEvent(event);
    });
    deps.sse.broadcast({ type: 'timeline_updated', eventId: event.id, taskId: event.taskId });
  };

  const loadRoutingSnapshot = () => loadMessageRoutingSnapshot(deps, [body.taskId, body.replyToTaskId]);

  let { priorEvents, activeProjects, candidateTasks, recentMsgs } = loadRoutingSnapshot();
  const input = { text, taskReferenceText: rawText, explicitTaskId: body.taskId, replyToTaskId: body.replyToTaskId };
  const routeDirect = (projects: typeof activeProjects, candidates: Task[]): Stage0Result => {
    const targets = new Map(candidates.map((task) => [task.id, task]));
    for (const id of [body.taskId, body.replyToTaskId]) {
      const task = id ? deps.tasks.getTask(id) : null;
      if (task) targets.set(task.id, task);
    }
    for (const reference of taskReferencesInText(rawText)) {
      for (const task of deps.tasks.findTasksForReference(reference)) targets.set(task.id, task);
    }
    return runStage0Router(input, projects, [...targets.values()]);
  };
  const stage0: Stage0Result = body.mode === 'chat' ? { handled: false } : routeDirect(activeProjects, candidateTasks);

  const executeContinue = async (
    target: Task,
    subAction: string,
    instruction: string,
    trace: RouterTrace,
  ): Promise<void> => {
    const finalTrace: RouterTrace = { ...trace, finalAction: 'continue_task' };
    const recordContinue = (derived?: Task, extraMeta?: Record<string, unknown>) => {
      const eventId = `ev-${randomUUID().slice(0, 8)}`;
      recordIncoming({
      id: eventId, taskId: derived?.id ?? target.id,
      runId: null, sourceChannel, externalMessageId: body.externalMessageId ?? null,
      kind: 'user_message', content: text, steerConsumedByRunId: null,
      metadata: { routerTrace: finalTrace, routedTo: 'continue_task', taskOrigin: Boolean(derived), attachments, ...(extraMeta ?? {}) },
      createdAt: now,
      }, derived);
      return eventId;
    };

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
    if (target.status === 'queued' || (target.status === 'running' && deps.runManager?.hasActiveHandle(target.id))) {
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
      const suppliedDir = extractExistingDirFromText(rawText);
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
    const suppliedDir = extractExistingDirFromText(rawText);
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
  };

  // Stage 0 explicit #task continuation
  if (body.mode !== 'chat' && stage0.handled && stage0.decision?.action === 'continue_task') {
    const s0Dec = stage0.decision;
    const target = deps.tasks.getTask(s0Dec.taskId);
    if (!target) throw new HttpError(409, 'task_target_missing', '找不到指定的事项。请从事项列表重新选择。');
    await executeContinue(target, s0Dec.subAction, s0Dec.instruction, {
      stage: 0,
      systemPrompt: 'Stage 0 deterministic #task router',
      userPrompt: text,
      rawResponse: JSON.stringify(s0Dec, null, 2),
      decision: s0Dec,
      finalAction: 'continue_task',
    });
    return;
  }

  let shouldCreateTask = body.mode === 'task' || stage0.decision?.action === 'create_task';
  let routedProjectId: string | null = stage0.matchedProjectId ?? null;
  let routedTitle = stage0.decision?.action === 'create_task' ? stage0.decision.title : text.slice(0, 60);
  let routedGoal = stage0.decision?.action === 'create_task' ? (stage0.decision.clarifiedGoal ?? text) : text;
  let routedUpstreamTaskIds: string[] = [];
  let routedWorkerProfile: string = stage0.decision?.action === 'create_task' ? stage0.decision.workerProfile : 'general';
  let routedExecutionMode: Task['executionMode'] = stage0.decision?.action === 'create_task' ? stage0.decision.executionMode : 'standard';
  const suppliedDirAtCreate = extractExistingDirFromText(rawText);
  if (suppliedDirAtCreate && !routedProjectId) {
    routedProjectId = findProjectByPath(suppliedDirAtCreate, activeProjects)?.id ?? null;
  }

  let routerTrace: RouterTrace = {
    stage: body.mode && body.mode !== 'auto' ? 'manual' : 0,
    systemPrompt: body.mode === 'task' ? 'Manual override: force task' : body.mode === 'chat' ? 'Manual override: force chat' : 'Stage 0 deterministic router',
    userPrompt: text,
    rawResponse: JSON.stringify({ mode: body.mode ?? 'auto', explicitProjectId: routedProjectId }),
    decision: shouldCreateTask
      ? { action: 'create_task', projectId: routedProjectId, title: routedTitle, needsClarification: false, clarificationQuestions: [], clarifiedGoal: text, workspaceHint: { kind: 'none' }, workerProfile: routedWorkerProfile, executionMode: 'standard', preferredCore: 'auto', suggestedSkills: [], upstreamTaskIds: [], confidence: 1 }
      : { action: 'route_to_chat', confidence: 1 },
    finalAction: shouldCreateTask ? 'create_task' : 'route_to_chat',
  };

  const recordRootMessage = (task?: Task) => {
    const userEvId = `ev-${randomUUID().slice(0, 8)}`;
    recordIncoming({
      id: userEvId, taskId: task?.id ?? null, runId: null, sourceChannel,
      externalMessageId: body.externalMessageId ?? null, kind: 'user_message', content: text,
      steerConsumedByRunId: null,
      metadata: { routerTrace, routedTo: task ? 'task' : 'chat', taskOrigin: Boolean(task), attachments },
      createdAt: now,
    }, task);
    deps.alwaysOn?.enqueueInbox({
      sourceChannel, eventType: 'user_message', batchKey: `${sourceChannel}:main`, dedupeKey: body.dedupeKey ?? `${sourceChannel}:${body.externalMessageId ?? userEvId}`,
      payload: { kind: 'user_message', text, mode: body.mode ?? 'auto', attachments: [] },
      taskId: task?.id ?? null, alreadyProcessed: true,
    });
    return userEvId;
  };

  const replyInChat = (reply: string) => {
    const originEventId = recordRootMessage();
    const replyEventId = recordAssistantReply(deps, sourceChannel, routerTrace, text, reply);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'chat', reply, task: null, originEventId, replyEventId, routerTrace }));
  };

  if (body.mode !== 'chat' && stage0.handled && stage0.decision?.action === 'manage_meta') {
    routerTrace = { ...routerTrace, decision: stage0.decision, finalAction: 'manage_meta' };
    const reply = await executeMetaDecision(deps, stage0.decision.operation, stage0.decision.taskId, stage0.decision.targetProjectId);
    replyInChat(reply ?? '操作未完成。');
    return;
  }

  if (!shouldCreateTask && body.mode !== 'chat') {
    const activeRouter = deps.settings?.getActiveProvider('router');
    const hasLlm = Boolean(deps.settings && deps.ops && activeRouter && (activeRouter.profile.apiKey || activeRouter.profile.baseUrl.includes('127.0.0.1') || activeRouter.profile.baseUrl.includes('localhost')));
    if (hasLlm && deps.settings && deps.ops) {
      try {
        const routerSvc = getRouterService()!;
        const outcome = await routerSvc.enqueueRoute(() => {
          const fresh = loadRoutingSnapshot();
          priorEvents = fresh.priorEvents;
          activeProjects = fresh.activeProjects;
          candidateTasks = fresh.candidateTasks;
          recentMsgs = fresh.recentMsgs;
          return {
            input,
            projects: fresh.activeProjects,
            candidateTasks: fresh.candidateTasks,
            recentMessages: fresh.recentMsgs,
            options: {
              forceTask: body.mode === 'task',
              taskSummaries: fresh.taskSummaries,
              stage0: routeDirect(fresh.activeProjects, fresh.candidateTasks),
            },
          };
        });
        routerTrace = outcome.trace;
        if (outcome.kind === 'needs_confirmation') {
          routerTrace = { ...outcome.trace, finalAction: 'needs_confirmation' };
          replyInChat(outcome.prompt);
          return;
        }
        const dec = outcome.decision;
        if (outcome.trace.parseError) {
          routerTrace = { ...outcome.trace, finalAction: 'needs_confirmation' };
          replyInChat('我没能可靠判断这条消息要继续哪个任务还是另开任务。请补充任务名称/编号，或说明“新建任务”。');
          return;
        }
        if (dec.action === 'direct_reply') {
          routerTrace = { ...outcome.trace, finalAction: 'direct_reply' };
          replyInChat(dec.reply);
          return;
        }
        if (dec.action === 'manage_meta') {
          routerTrace = { ...outcome.trace, finalAction: 'manage_meta' };
          replyInChat((await executeMetaDecision(deps, dec.operation, dec.taskId, dec.targetProjectId)) ?? '操作未完成。');
          return;
        }
        if (dec.action === 'continue_task') {
          const latestTarget = deps.tasks.getTask(dec.taskId);
          if (latestTarget) {
            await executeContinue(latestTarget, dec.subAction, dec.instruction, routerTrace);
            return;
          }
          routerTrace = { ...routerTrace, finalAction: 'needs_confirmation', parseError: `Task ${dec.taskId} is unavailable.` };
          replyInChat('我没找到要继续的任务。请补充任务编号，或说明要新建任务。');
          return;
        }
        if (dec.action === 'create_task') {
          shouldCreateTask = true;
          routedProjectId = dec.projectId && activeProjects.some((p) => p.id === dec.projectId) ? dec.projectId : (routedProjectId ?? null);
          routedTitle = dec.title || routedTitle;
          if (dec.clarifiedGoal) routedGoal = dec.clarifiedGoal;
          if (Array.isArray(dec.upstreamTaskIds) && dec.upstreamTaskIds.length > 0) {
            routedUpstreamTaskIds = dec.upstreamTaskIds.filter((id) => candidateTasks.some((t) => t.id === id));
          }
          if (dec.workerProfile) routedWorkerProfile = dec.workerProfile;
          if (dec.executionMode) routedExecutionMode = dec.executionMode;
        } else {
          const recentUnmerged = findRecentUnmergedDeliveryTask(priorEvents, candidateTasks, nowMs);
          if (recentUnmerged && REFERENTIAL_FOLLOWUP_RE.test(rawText) && !FOLLOWUP_HINT_RE.test(rawText) && !suppliedDirAtCreate) {
            const latestRecent = deps.tasks.getTask(recentUnmerged.id) ?? recentUnmerged;
            routerTrace = { ...routerTrace, overriddenBy: 'heuristic_referential_followup', finalAction: 'continue_task' };
            await executeContinue(latestRecent, 'spawn_followup_task', text, routerTrace);
            return;
          }
          if (recentUnmerged && (body.mode === 'task' || FOLLOWUP_HINT_RE.test(rawText) || Boolean(suppliedDirAtCreate))) {
            const latestRecent = deps.tasks.getTask(recentUnmerged.id) ?? recentUnmerged;
            routerTrace = {
              ...routerTrace,
              overriddenBy: body.mode === 'task' ? 'force_task_followup_reopen' : 'heuristic_followup_reopen',
              finalAction: 'continue_task',
            };
            await executeContinue(latestRecent, 'reopen_unmerged', text, routerTrace);
            return;
          }
          if (!routerTrace.parseError && (body.mode === 'task' || ACTIONABLE_RE.test(rawText) || (Boolean(stage0.matchedProjectId) && attachments.length > 0))) {
            shouldCreateTask = true;
            if (stage0.matchedProjectId && !routedProjectId) routedProjectId = stage0.matchedProjectId;
            if (routedWorkerProfile === 'general' && stage0.matchedProjectId) routedWorkerProfile = 'coding';
            routerTrace = {
              ...routerTrace,
              overriddenBy: body.mode === 'task' ? 'manual_force_task' : 'heuristic_actionable',
              finalAction: 'create_task',
            };
          }
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const errMsg = err instanceof Error ? err.message : String(err);
        routerTrace = { ...routerTrace, stage: 'heuristic', parseError: errMsg, finalAction: 'needs_confirmation' };
        replyInChat('路由模型暂时不可用或返回了无法识别的结果，这条消息没有启动新任务。请重试，或显式切换到“任务”模式。');
        return;
      }
    } else {
      const recentUnmerged = findRecentUnmergedDeliveryTask(priorEvents, candidateTasks, nowMs);
      if (recentUnmerged && REFERENTIAL_FOLLOWUP_RE.test(rawText) && !FOLLOWUP_HINT_RE.test(rawText) && !suppliedDirAtCreate) {
        const latestRecent = deps.tasks.getTask(recentUnmerged.id) ?? recentUnmerged;
        routerTrace = { ...routerTrace, stage: 'heuristic', overriddenBy: 'heuristic_referential_followup', finalAction: 'continue_task' };
        await executeContinue(latestRecent, 'spawn_followup_task', text, routerTrace);
        return;
      }
      if (recentUnmerged && (body.mode === 'task' || FOLLOWUP_HINT_RE.test(rawText) || Boolean(suppliedDirAtCreate))) {
        const latestRecent = deps.tasks.getTask(recentUnmerged.id) ?? recentUnmerged;
        routerTrace = {
          ...routerTrace,
          stage: 'heuristic',
          overriddenBy: body.mode === 'task' ? 'force_task_followup_reopen' : 'heuristic_followup_reopen',
          finalAction: 'continue_task',
        };
        await executeContinue(latestRecent, 'reopen_unmerged', text, routerTrace);
        return;
      }
      if (body.mode === 'task' || ACTIONABLE_RE.test(rawText) || (Boolean(stage0.matchedProjectId) && attachments.length > 0)) {
        shouldCreateTask = true;
        if (routedWorkerProfile === 'general' && stage0.matchedProjectId) routedWorkerProfile = 'coding';
        routerTrace = {
          ...routerTrace,
          stage: body.mode === 'task' ? 'manual' : 'heuristic',
          overriddenBy: body.mode === 'task' ? 'manual_force_task' : 'heuristic_actionable',
          finalAction: 'create_task',
        };
      }
    }
  }

  if (shouldCreateTask) {
    const configuredExec = deps.settings?.getStored().defaultExecutor ?? 'builtin';
    const available = deps.executors.listIds();
    const execId = available.includes(configuredExec) ? configuredExec : (available.includes('builtin') ? 'builtin' : (available[0] ?? 'mock'));
    const taskId = `task-${randomUUID().slice(0, 8)}`;
    const runId = `run-${randomUUID().slice(0, 8)}`;
    if (!routedProjectId) {
      const byName = activeProjects.find((p) => text.toLowerCase().includes(p.name.toLowerCase()));
      if (byName) routedProjectId = byName.id;
      else {
        const histText = recentMsgs.slice(-4).join('\n').toLowerCase();
        const byHist = activeProjects.find((p) => histText.includes(p.name.toLowerCase()));
        if (byHist) routedProjectId = byHist.id;
      }
    }
    if (routedUpstreamTaskIds.length === 0 && needsConversationContext(rawText)) {
      const recentDelivery = findRecentDeliveryTask(priorEvents, candidateTasks, nowMs);
      if (recentDelivery) {
        routedUpstreamTaskIds = [recentDelivery.id];
        if (!routedProjectId && recentDelivery.projectId) routedProjectId = recentDelivery.projectId;
      }
    }
    const enrichedGoal = enrichReferentialGoal(rawText, routedGoal, priorEvents);
    const workspaceMode: Task['workspaceMode'] =
      suppliedDirAtCreate && !routedProjectId ? { kind: 'directory', targetPath: suppliedDirAtCreate } : { kind: 'none' };
    const task: Task = {
      id: taskId,
      projectId: routedProjectId,
      title: routedTitle,
      intent: text,
      clarifiedGoal: enrichedGoal,
      workspaceMode,
      workerProfile: routedWorkerProfile,
      executionMode: routedExecutionMode,
      executorId: execId,
      status: 'running',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: routedUpstreamTaskIds,
      activeRunId: runId,
      createdAt: now,
      updatedAt: now,
    };
    const originEventId = recordRootMessage(task);
    deps.sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
    if (deps.runManager) void deps.runManager.startRun(task, runId, undefined, attachments);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'task', task, reply: null, originEventId, routerTrace }));
    return;
  }

  const originEventId = recordRootMessage();
  const activeChat = deps.settings?.getActiveProvider('chat');
  let replyText = '请先前往「模型与设置」页面配置大模型 Base URL、API Key 与模型名称，保存后即可直接对话。';
  if (deps.settings && activeChat && (activeChat.profile.apiKey || activeChat.profile.baseUrl.includes('127.0.0.1') || activeChat.profile.baseUrl.includes('localhost'))) {
    try {
      const pinned = deps.memories?.listPinned('user', null) ?? [];
      const memBlock = pinned.length > 0 ? `\nUser preferences:\n${pinned.map((m) => `- ${m.content}`).join('\n')}` : '';
      const projBlock = activeProjects.length > 0
        ? `\nRegistered projects:\n${activeProjects.map((p) => `- ${p.name} (${p.workspacePaths.find((w) => w.isPrimary)?.path ?? 'no path'})`).join('\n')}`
        : '';
      const historyMsgs = priorEvents
        .filter((e) => !e.taskId && !e.metadata?.supersededByEventId && (e.kind === 'user_message' || e.kind === 'assistant_reply'))
        .slice(-8)
        .map((e) => ({
          role: (e.kind === 'user_message' ? 'user' : 'assistant') as 'user' | 'assistant',
          content: e.content.slice(0, 600),
        }));
      const completion = await deps.settings.completeChatWithFallback([
        { role: 'system', content: `You are Pegas, a concise personal AI assistant. Reply in the user language and use the conversation history and registered projects to resolve references.${memBlock}${projBlock}` },
        ...historyMsgs,
        { role: 'user', content: text },
      ]);
      replyText = completion.content || '(empty response)';
      deps.ops?.recordUsage({
        source: 'chat',
        projectId: null,
        taskId: null,
        runId: null,
        executorId: null,
        provider: completion.provider,
        model: completion.model,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        cacheReadTokens: completion.cacheReadTokens,
        cacheWriteTokens: 0,
        estimatedCostUsd: completion.estimatedCostUsd,
      });
    } catch (err) {
      replyText = `模型调用失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const replyEvId = recordAssistantReply(deps, sourceChannel, routerTrace, text, replyText, null, { replyToEventId: originEventId });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ route: 'chat', reply: replyText, task: null, originEventId, replyEventId: replyEvId, routerTrace }));
}
