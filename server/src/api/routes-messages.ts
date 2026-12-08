import { planTrace, validatePlanRequest } from './routes-session-harness.js';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Task, TimelineEvent } from '@pegas/contracts';
import { DeliveryIntentSchema } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import { attachmentFormat } from '../domain/uploaded-attachments.js';
import { parseStage0Command, rejectRetiredTeamCommand, runStage0Router, runV3Stage0Router, taskReferencesInText, type Stage0Result } from '../domain/router.js';
import { taskReadbackScope, type TaskReadbackScope } from '../domain/task-transition.js';
import type { PureRouterService, RouterTrace, V3Classifier } from '../domain/router-service.js';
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
import { resolveUploadedAttachments, type UploadedAttachment } from './upload-and-telegram.js';
import { loadMessageRoutingSnapshot, routingTaskAccess } from './routes-message-followups.js';
import { executeMetaDecision } from './routes-message-meta.js';
import { executeMessageContinuation } from './routes-message-continue.js';
import { composeChatReply, generateChatReply, recordAssistantReply, type ChatReply } from './routes-message-replies.js';
import { commitChatReply, readChatFlight, sendV3ChatReply } from './routes-v3-chat.js';
import { isTaskTargetConflict, selectV3MessageRoute } from './routes-v3-message.js';
import { commitRoutingReceipt, openRoutingClarification, readRoutingReceipt, refreshRoutingReceipt, requireCurrentTelegramPhoto, routingAccount, routingClarificationKey, routingSource, sendRoutingReceipt } from './routes-v3-clarification.js';
import { dispatchV3Message, resolveRequestedWorkspaceDir, type V3TaskSelection } from './routes-v3-dispatch.js';
import { stopFromMessage, telegramStopRequest } from './routes-v3-stop.js';

export async function handlePostMessage(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>,
  getRouterService: () => PureRouterService | null,
): Promise<void> {
  const body = (await readJson(req)) as {
    text?: string; planMode?: boolean; mode?: 'auto' | 'chat' | 'task'; taskId?: string | null; replyToTaskId?: string | null;
    sourceChannel?: 'web' | 'telegram'; telegramChatId?: string; externalMessageId?: string | null;
    dedupeKey?: string | null; clientMessageId?: string; deliveryIntent?: unknown;
    expectedRunId?: string | null; workspaceDir?: string | null; attachments?: UploadedAttachment[];
  };
  const requestedWorkspaceDir = resolveRequestedWorkspaceDir(body.workspaceDir, deps.config.homeDir);
  const candidate = Boolean(deps.config.piRpcBinary);
  const workspacePolicy = candidate ? (deps.settings?.getStored().approvalPolicy ?? 'ask') : undefined;
  const intent = DeliveryIntentSchema.safeParse(candidate ? (body.deliveryIntent ?? 'steer') : 'steer');
  if (!intent.success) throw new HttpError(400, 'invalid_delivery_intent', '请选择实时插话、排队或中止重跑。');
  const sourceChannel = candidate ? routingSource(req, deps, body.sourceChannel) : (body.sourceChannel ?? 'web');
  const account = candidate ? routingAccount(sourceChannel, body.telegramChatId) : sourceChannel;
  const requestedAttachments = Array.isArray(body.attachments) ? body.attachments : [];
  const rawText = (body.text ?? '').trim();
  const stopCommand = candidate && !requestedAttachments.length && rawText === '/stop';
  const identity = sourceChannel === 'telegram' ? body.externalMessageId : body.clientMessageId;
  const clientMessageId = candidate && sourceChannel === 'web' ? body.clientMessageId : undefined;
  const clarificationRequest = stopCommand && sourceChannel === 'telegram' ? telegramStopRequest(account, identity)
    : candidate ? routingClarificationKey(account, identity, {
      text: body.text ?? '', mode: body.mode ?? 'auto', taskId: body.taskId ?? null, replyToTaskId: body.replyToTaskId ?? null,
      expectedRunId: body.expectedRunId, deliveryIntent: intent.data, ...(body.planMode ? { planMode: true } : {}), ...(requestedWorkspaceDir ? { workspaceDir: requestedWorkspaceDir } : {}), attachments: requestedAttachments.map((attachment) => attachment?.id),
    }) : undefined;
  const readPriorReply = () => readRoutingReceipt(deps, clarificationRequest) ?? readChatFlight(deps, clarificationRequest);
  const recorded = readPriorReply();
  if (recorded) {
    sendRoutingReceipt(res, await recorded);
    return;
  }
  rejectRetiredTeamCommand(rawText);
  if (stopCommand) {
    sendRoutingReceipt(res, stopFromMessage(deps, { source: sourceChannel, account, identity,
      externalMessageId: body.externalMessageId, request: clarificationRequest }));
    return;
  }
  if (deps.emergencyStop?.paused && rawText !== '/tasks' && parseStage0Command(rawText)?.command !== 'list_waiting') {
    throw new HttpError(409, 'execution_paused', deps.emergencyStop.status().message);
  }
  const attachments = candidate ? resolveUploadedAttachments(deps.config.inboxFilesDir, requestedAttachments, deps.ops) : requestedAttachments;
  const hasImage = candidate && attachments.some(({ originalName }) => attachmentFormat(originalName) === 'image');
  const requireCurrentPhoto = () => hasImage && sourceChannel === 'telegram'
    ? requireCurrentTelegramPhoto(deps, body.telegramChatId, body.externalMessageId) : undefined;
  requireCurrentPhoto();
  if (!rawText && attachments.length === 0) throw new HttpError(400, 'validation_error', 'Message text or attachment is required.');
  const attNote = attachments.length > 0 ? `\n[附件] ${attachments.map((a) => candidate ? a.originalName : `${a.originalName} (${a.path})`).join(', ')}` : '';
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
  const recordIncoming = (event: TimelineEvent, task?: Task, broadcast = true) => {
    deps.tx.run(() => {
      if (task) deps.tasks.insertTask(task);
      if (task && event.runId) deps.tasks.writeAheadQueuedRun(task, event.runId);
      if (!deps.tasks.insertTimelineEvent(event) && candidate) throw new HttpError(409, 'message_id_conflict', '该来源的消息标识已被使用。');
    });
    if (broadcast) deps.sse.broadcast({ type: 'timeline_updated', eventId: event.id, taskId: event.taskId });
  };
  const canViewTask = routingTaskAccess(deps, sourceChannel === 'telegram' && candidate ? body.externalMessageId ?? null : undefined);
  const loadRoutingSnapshot = () => loadMessageRoutingSnapshot(deps, [body.taskId, body.replyToTaskId], canViewTask);

  let { priorEvents, activeProjects, candidateTasks, recentMsgs } = loadRoutingSnapshot();
  const input = { text, taskReferenceText: rawText, explicitTaskId: body.taskId, replyToTaskId: body.replyToTaskId };
  const routeDirect = (projects: typeof activeProjects, candidates: Task[]): Stage0Result => {
    const targets = new Map(candidates.map((task) => [task.id, task]));
    for (const id of [body.taskId, body.replyToTaskId]) {
      const task = id ? deps.tasks.getTask(id) : null;
      if (task && canViewTask(task.id)) targets.set(task.id, task);
    }
    for (const reference of taskReferencesInText(rawText)) {
      for (const task of deps.tasks.findTasksForReference(reference)) if (canViewTask(task.id)) targets.set(task.id, task);
    }
    return (candidate ? runV3Stage0Router : runStage0Router)(input, projects, [...targets.values()]);
  };
  const command = candidate && !hasImage ? parseStage0Command(rawText) : undefined;
  const knownReadback = candidate && !attachments.length
    ? taskReadbackScope(rawText, candidateTasks.map((task) => task.title)) ?? undefined : undefined;
  const clarify = (reply: string, routerTrace: RouterTrace, readbackScope = knownReadback, explicitProjectId?: string | null) => {
    const receipt = openRoutingClarification(deps, {
      taskId: null, runId: null, sourceChannel, externalMessageId: body.externalMessageId ?? null, content: text,
      steerConsumedByRunId: null, metadata: { routerTrace, attachments, originalText: body.text ?? '',
        explicitProjectId, workspacePolicy, ...(requestedWorkspaceDir ? { workspaceDir: requestedWorkspaceDir } : {}), ...(clientMessageId ? { clientMessageId } : {}) }, createdAt: now,
    }, reply, routerTrace, clarificationRequest, { intent: intent.data, account, readbackScope });
    sendRoutingReceipt(res, receipt);
  };
  validatePlanRequest(body, candidate, sourceChannel, Boolean(deps.ops), Boolean(command));
  let stage0: Stage0Result;
  try {
    stage0 = body.mode === 'chat' || command ? { handled: false } : routeDirect(activeProjects, candidateTasks);
  } catch (error) {
    if (!candidate || !isTaskTargetConflict(error)) throw error;
    if (body.planMode) throw new HttpError(409, 'ambiguous_plan', '请为方案选择一个明确的项目。');
    return clarify('消息指向多个事项。请选择这条消息的归属。', {
      stage: 0, systemPrompt: '', userPrompt: '', rawResponse: '', decision: null,
      finalAction: 'needs_confirmation', overriddenBy: error.code,
    });
  }

  const dispatch = async (selection: V3TaskSelection, trace: RouterTrace, readbackScope?: TaskReadbackScope) => {
    sendRoutingReceipt(res, await dispatchV3Message(deps, {
      source: sourceChannel, account, externalMessageId: body.externalMessageId, text, rawText, attachments, intent: intent.data, trace,
      request: clarificationRequest, clientMessageId, readbackScope, workspacePolicy, planMode: body.planMode,
    }, () => ({ selection, telegramPhotoAccount: requireCurrentPhoto() })));
  };
  if (body.planMode) {
    return dispatch({ kind: 'create', projectId: stage0.matchedProjectId ?? null, title: text.slice(0, 60), goal: text, upstreamTaskIds: [], workspaceDir: requestedWorkspaceDir }, planTrace(text));
  }
  const executeContinue = (target: Task, subAction: string, instruction: string, trace: RouterTrace, readbackScope?: TaskReadbackScope) => candidate
    ? dispatch({ kind: 'continue', taskId: target.id, expectedRunId: body.expectedRunId !== undefined ? body.expectedRunId : target.activeRunId }, trace, readbackScope)
    : executeMessageContinuation({ deps, res, sourceChannel, externalMessageId: body.externalMessageId, now,
      text, rawText, attachments, activeProjects, recordIncoming }, target, subAction, instruction, trace);

  if (body.mode !== 'chat' && stage0.handled && stage0.decision?.action === 'continue_task') {
    const s0Dec = stage0.decision;
    const target = deps.tasks.getTask(s0Dec.taskId);
    if (!target) throw new HttpError(409, 'task_target_missing', '找不到指定的事项。请从事项列表重新选择。');
    const decision = candidate
      ? { action: s0Dec.action, taskId: s0Dec.taskId, instruction: s0Dec.instruction, confidence: s0Dec.confidence } : s0Dec;
    const trace: RouterTrace = {
      stage: 0,
      systemPrompt: 'Stage 0 deterministic #task router',
      userPrompt: text,
      rawResponse: JSON.stringify(decision),
      decision,
      finalAction: 'continue_task',
    };
    if (knownReadback && !taskReadbackScope(rawText, [target.title])) {
      return clarify('请选择要查询的已有事项。', {
        ...trace, finalAction: 'needs_confirmation', overriddenBy: 'readback_target_conflict',
      });
    }
    return executeContinue(target, s0Dec.subAction, s0Dec.instruction, trace, knownReadback);
  }

  let shouldCreateTask = (body.mode === 'task' && !knownReadback) || stage0.decision?.action === 'create_task';
  let routedProjectId: string | null = stage0.matchedProjectId ?? null;
  let routedTitle = stage0.decision?.action === 'create_task' ? stage0.decision.title : text.slice(0, 60);
  let routedGoal = stage0.decision?.action === 'create_task' ? (stage0.decision.clarifiedGoal ?? text) : text;
  let routedUpstreamTaskIds: string[] = [];
  let routedWorkerProfile: string = stage0.decision?.action === 'create_task' ? stage0.decision.workerProfile : 'general';
  const suppliedDirAtCreate = candidate ? null : extractExistingDirFromText(rawText);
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

  const recordRootMessage = (task?: Task, broadcast = true) => {
    const userEvId = `ev-${randomUUID().slice(0, 8)}`;
    recordIncoming({
      id: userEvId, taskId: task?.id ?? null, runId: null, sourceChannel,
      externalMessageId: body.externalMessageId ?? null, kind: 'user_message', content: text,
      steerConsumedByRunId: null,
      metadata: { routerTrace, routedTo: task ? 'task' : 'chat', taskOrigin: Boolean(task), attachments,
        ...(clientMessageId ? { clientMessageId } : {}) },
      createdAt: now,
    }, task, broadcast);
    deps.alwaysOn?.enqueueInbox({
      sourceChannel, eventType: 'user_message', batchKey: `${sourceChannel}:main`, dedupeKey: body.dedupeKey ?? `${sourceChannel}:${body.externalMessageId ?? userEvId}`,
      payload: { kind: 'user_message', text, mode: body.mode ?? 'auto', attachments: [] },
      taskId: task?.id ?? null, alreadyProcessed: true,
    });
    return userEvId;
  };

  const commitV3ChatReply = (reply: ChatReply) => commitChatReply(deps, {
    request: clarificationRequest, sourceChannel, routerTrace, text, recordOrigin: () => recordRootMessage(undefined, false),
  }, reply);
  const replyInChat = (reply: string) => {
    if (candidate) return sendRoutingReceipt(res, commitV3ChatReply({ reply }));
    const originEventId = recordRootMessage();
    const replyEventId = recordAssistantReply(deps, sourceChannel, routerTrace, text, reply);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'chat', reply, task: null, originEventId, replyEventId, routerTrace }));
  };
  const generateV3Chat = (history: typeof priorEvents, projects: typeof activeProjects) =>
    sendV3ChatReply(deps, res, clarificationRequest, sourceChannel === 'web' ? req.headers.accept : undefined,
      (emit) => generateChatReply(deps, history, text, projects, emit), commitV3ChatReply);

  if (body.mode !== 'chat' && stage0.handled && stage0.decision?.action === 'manage_meta') {
    routerTrace = { ...routerTrace, decision: stage0.decision, finalAction: 'manage_meta' };
    const reply = await executeMetaDecision(deps, stage0.decision.operation, stage0.decision.taskId, stage0.decision.targetProjectId, sourceChannel === 'telegram' ? body.externalMessageId ?? null : undefined);
    replyInChat(reply ?? '操作未完成。');
    return;
  }

  if (command) {
    routerTrace = { ...routerTrace, stage: 0, decision: command, finalAction: command.command, rawResponse: JSON.stringify(command) };
    const operation = command.command === 'list_tasks' ? 'list_active_tasks' : command.command;
    const execute = () => executeMetaDecision(deps, operation, command.command === 'cancel_task' ? command.taskId : null, null, sourceChannel === 'telegram' ? body.externalMessageId ?? null : undefined, command.command === 'list_waiting' ? command.schedulePage : undefined);
    if (command.command === 'list_tasks' || command.command === 'list_waiting') {
      replyInChat((await execute()) ?? '操作未完成。');
      return;
    }
    const { receipt, created } = commitRoutingReceipt(deps, clarificationRequest, () => ({
      statusCode: 200, body: { route: 'chat', reply: '已登记停止请求。请在事项列表查看当前状态。', task: null,
        originEventId: recordRootMessage(undefined, false), routerTrace },
    }));
    if (created) {
      const originEventId = receipt.body.originEventId;
      deps.sse.broadcast({ type: 'timeline_updated', eventId: originEventId, taskId: null });
      try {
        receipt.body.reply = (await execute()) ?? '操作未完成。';
      } catch (error) {
        receipt.body.reply = error instanceof HttpError ? error.message : '未能确认停止结果。请查看当前事项状态。';
      }
      deps.tx.run(() => {
        receipt.body.replyEventId = recordAssistantReply(deps, sourceChannel, routerTrace, text, receipt.body.reply!, null, { replyToEventId: originEventId }, false);
        refreshRoutingReceipt(deps, clarificationRequest, receipt);
      });
      if (receipt.body.replyEventId) deps.sse.broadcast({ type: 'timeline_updated', eventId: receipt.body.replyEventId, taskId: null });
    }
    sendRoutingReceipt(res, receipt);
    return;
  }

  if (candidate && !shouldCreateTask && body.mode !== 'chat') {
    const commitRoute = async (classify?: V3Classifier) => {
      const replay = readPriorReply();
      if (replay) return sendRoutingReceipt(res, await replay);
      const result = await selectV3MessageRoute({
        text: rawText, attachmentNames: attachments.map(({ originalName }) => originalName), hasImage, classify,
        loadSnapshot: loadRoutingSnapshot, stage0: (snapshot) => routeDirect(snapshot.activeProjects, snapshot.candidateTasks), deps,
      });
      const settled = readPriorReply();
      if (settled) return sendRoutingReceipt(res, await settled);
      requireCurrentPhoto();
      routerTrace = result.trace;
      if (result.kind === 'clarify') return clarify(result.clarification, routerTrace, result.readbackScope, stage0.explicitProjectId);
      if (result.kind === 'continue') return executeContinue(result.target, 'steer_running', text, routerTrace, result.readbackScope);
      if (result.kind === 'create') {
        const { projectId, title, goal } = result.decision;
        const upstreamTaskIds = [...new Set(result.decision.upstreamTaskIds)].filter((id) => result.candidateTaskIds.has(id));
        return dispatch({ kind: 'create', projectId, title, goal, upstreamTaskIds, workerProfile: routedWorkerProfile, workspaceDir: requestedWorkspaceDir }, routerTrace);
      }
      const { activeProjects: projects, priorEvents: history } = loadRoutingSnapshot();
      await generateV3Chat(history, projects);
    };
    const router = getRouterService();
    return router ? router.enqueueV3(commitRoute) : commitRoute();
  }

  if (!candidate && !shouldCreateTask && body.mode !== 'chat') {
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
          replyInChat((await executeMetaDecision(deps, dec.operation, dec.taskId, dec.targetProjectId, sourceChannel === 'telegram' ? body.externalMessageId ?? null : undefined)) ?? '操作未完成。');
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

  if (candidate && shouldCreateTask) {
    await dispatch({ kind: 'create', projectId: routedProjectId, title: routedTitle, goal: routedGoal,
      upstreamTaskIds: routedUpstreamTaskIds, workerProfile: routedWorkerProfile, workspaceDir: requestedWorkspaceDir }, routerTrace);
    return;
  }

  if (shouldCreateTask) {
    const configuredExec = deps.settings?.getStored().defaultExecutor ?? 'pi';
    const available = deps.executors.listIds();
    const execId = available.includes(configuredExec) ? configuredExec : (available[0] ?? 'mock');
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
    const effectiveDir = requestedWorkspaceDir ?? suppliedDirAtCreate;
    const workspaceMode: Task['workspaceMode'] =
      effectiveDir && !routedProjectId ? { kind: 'directory', targetPath: effectiveDir } : { kind: 'none' };
    const task: Task = {
      id: taskId,
      projectId: routedProjectId,
      title: routedTitle,
      intent: text,
      clarifiedGoal: enrichedGoal,
      workspaceMode,
      workerProfile: routedWorkerProfile,
      executionMode: 'standard',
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

  if (candidate) return hasImage
    ? replyInChat('图片已保留。要读取图片，请将它发给当前事项或新建事项。')
    : generateV3Chat(priorEvents, activeProjects);
  const originEventId = recordRootMessage();
  const replyText = await composeChatReply(deps, priorEvents, text, activeProjects);
  const replyEvId = recordAssistantReply(deps, sourceChannel, routerTrace, text, replyText, null, { replyToEventId: originEventId });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ route: 'chat', reply: replyText, task: null, originEventId, replyEventId: replyEvId, routerTrace }));
}
