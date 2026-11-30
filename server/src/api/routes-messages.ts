import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Project, Task, TimelineEvent } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import { runStage0Router } from '../domain/router.js';
import type { PureRouterService, RouterTrace } from '../domain/router-service.js';
import { expandHome } from '../executor/run-manager-helpers.js';
import type { ServerDeps } from './server.js';
import type { UploadedAttachment } from './upload-and-telegram.js';

const ACTIONABLE_RE = /(帮我|我想|我要|需要|增加|新增|添加|加上|修改|修复|重构|优化|改进|改成|改为|调整|合并|统计|实现|支持|展示|显示|升级|编写|写一个|创建|删除|运行|执行|测试|抓取|搜索|下载|查看文件|读取|目录|代码|报错|bug|定时|提醒|记住|保存记忆|排查|分析项目|git|shell|终端|脚本)/i;
const FOLLOWUP_HINT_RE = /(移动了|位置|路径|在\s*(?:\/|~\/)|继续|接着|再试|重跑|它现在|他现在|这个目录|那个目录|已经复制|已复制|改好了|我改了)/i;
const PATH_EXTRACT_RE = /((?:~\/|\/)[A-Za-z0-9._\-\/]+)/g;

function extractExistingDirFromText(text: string): string | null {
  for (const m of text.matchAll(PATH_EXTRACT_RE)) {
    const raw = m[1]?.replace(/[。，,;；)）\]】]+$/, '');
    if (!raw || raw.length < 3) continue;
    const expanded = expandHome(raw);
    try {
      if (existsSync(expanded) && statSync(expanded).isDirectory()) {
        return raw;
      }
    } catch {
      // Ignore unreadable candidate path
    }
  }
  return null;
}

function findProjectByPath(dirPath: string, projects: Project[]): Project | null {
  const target = expandHome(dirPath).replace(/\/+$/, '');
  for (const p of projects) {
    for (const ws of p.workspacePaths) {
      if (expandHome(ws.path).replace(/\/+$/, '') === target) {
        return p;
      }
    }
  }
  return null;
}

function findRecentUnmergedDeliveryTask(priorEvents: TimelineEvent[], candidateTasks: Task[], nowMs: number): Task | null {
  const recent = [...priorEvents].reverse().find((e) => e.kind === 'delivery_card' && e.taskId);
  if (!recent?.taskId) return null;
  const ageMs = nowMs - Date.parse(recent.createdAt);
  if (!Number.isFinite(ageMs) || ageMs > 20 * 60_000) return null;
  const task = candidateTasks.find((t) => t.id === recent.taskId);
  if (!task || task.mergedAt) return null;
  return task;
}

export async function handlePostMessage(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>,
  getRouterService: () => PureRouterService | null,
): Promise<void> {
  const body = (await readJson(req)) as { text?: string; mode?: 'auto' | 'chat' | 'task'; attachments?: UploadedAttachment[] };
  const attachments = Array.isArray(body.attachments) ? body.attachments : [];
  const rawText = (body.text ?? '').trim();
  if (!rawText && attachments.length === 0) throw new HttpError(400, 'validation_error', 'Message text or attachment is required.');
  const attNote = attachments.length > 0 ? `\n[附件] ${attachments.map((a) => `${a.originalName} (${a.path})`).join(', ')}` : '';
  const text = (rawText || `请处理我上传的附件：${attachments.map((a) => a.originalName).join(', ')}`) + attNote;

  const now = new Date().toISOString();
  const nowMs = Date.parse(now);
  const priorEvents = deps.tasks.listTimelineEvents(14);
  const activeProjects = deps.projects.listActive();

  // Combine active + recently updated tasks so Router can follow up completed/failed tasks too!
  const taskMap = new Map<string, Task>();
  for (const t of deps.tasks.listActiveTasks()) taskMap.set(t.id, t);
  for (const t of deps.tasks.listTasks(10)) {
    if (!taskMap.has(t.id)) taskMap.set(t.id, t);
  }
  const candidateTasks = Array.from(taskMap.values()).slice(0, 12);

  const taskSummaries: Record<string, string> = {};
  for (const t of candidateTasks) {
    const deliv = [...priorEvents].reverse().find((e) => e.taskId === t.id && e.kind === 'delivery_card');
    if (deliv) {
      taskSummaries[t.id] = deliv.content.slice(0, 220);
    } else {
      const lastRun = deps.tasks.listRunsByTask(t.id)[0];
      if (lastRun?.summary || lastRun?.errorMessage) {
        taskSummaries[t.id] = (lastRun.summary ?? lastRun.errorMessage ?? '').slice(0, 220);
      }
    }
  }

  const stage0 = runStage0Router({ text }, activeProjects, candidateTasks);
  const recentMsgs = priorEvents.map((e) => {
    const role = e.kind === 'user_message'
      ? '[用户]'
      : e.kind === 'delivery_card'
        ? `[任务交付${e.taskId ? ` task=${e.taskId}` : ''}]`
        : '[助手]';
    return `${role} ${e.content.slice(0, 240)}`;
  });

  const executeContinue = async (
    target: Task,
    subAction: string,
    instruction: string,
    trace: RouterTrace,
  ): Promise<void> => {
    const finalTrace: RouterTrace = { ...trace, finalAction: 'continue_task' };
    const userEvId = `ev-${randomUUID().slice(0, 8)}`;
    deps.tasks.insertTimelineEvent({
      id: userEvId,
      taskId: target.id,
      runId: null,
      sourceChannel: 'web',
      externalMessageId: null,
      kind: 'user_message',
      content: text,
      steerConsumedByRunId: null,
      metadata: { routerTrace: finalTrace, routedTo: 'continue_task', attachments },
      createdAt: now,
    });
    deps.sse.broadcast({ type: 'timeline_updated', eventId: userEvId, taskId: target.id });

    // 1. Currently live running task -> steer in-place
    if (target.status === 'running' && deps.runManager?.hasActiveHandle(target.id)) {
      await deps.runManager.steer(target.id, instruction);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ route: 'task', continued: true, task: deps.tasks.getTask(target.id), reply: null, routerTrace: finalTrace }));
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
      const derived: Task = {
        id: newTaskId,
        projectId: matchedByPath?.id ?? target.projectId,
        title: `${target.title.slice(0, 42)} · 续`,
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
      deps.tasks.insertTask(derived);
      deps.sse.broadcast({ type: 'task_updated', taskId: newTaskId, status: 'running' });
      if (deps.runManager) void deps.runManager.startRun(derived, newRunId, undefined, attachments);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ route: 'task', continued: true, task: derived, reply: null, routerTrace: finalTrace }));
      return;
    }

    // 3. Reopen unmerged completed / failed / cancelled / clarifying / parked task in-place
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
    if (deps.runManager) void deps.runManager.startRun(updated, newRunId, instruction, attachments);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'task', continued: true, task: updated, reply: null, routerTrace: finalTrace }));
  };

  // Stage 0 explicit #task continuation
  if (body.mode !== 'chat' && stage0.handled && stage0.decision?.action === 'continue_task') {
    const s0Dec = stage0.decision;
    const target = candidateTasks.find((t) => t.id === s0Dec.taskId);
    if (target) {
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
  }

  let shouldCreateTask = Boolean(stage0.explicitProjectId) || stage0.decision?.action === 'create_task';
  let routedProjectId: string | null = stage0.matchedProjectId ?? null;
  let routedTitle = text.slice(0, 60);
  let routedGoal = text;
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

  if (!shouldCreateTask && body.mode !== 'chat') {
    const activeRouter = deps.settings?.getActiveProvider('router');
    const hasLlm = Boolean(deps.settings && deps.ops && activeRouter && (activeRouter.profile.apiKey || activeRouter.profile.baseUrl.includes('127.0.0.1') || activeRouter.profile.baseUrl.includes('localhost')));
    if (hasLlm && deps.settings && deps.ops) {
      try {
        const routerSvc = getRouterService()!;
        const outcome = await routerSvc.enqueueRoute(
          { text },
          activeProjects,
          candidateTasks,
          recentMsgs,
          { forceTask: body.mode === 'task', taskSummaries },
        );
        routerTrace = outcome.trace;
        const dec = outcome.kind === 'decision' ? outcome.decision : outcome.candidateDecision;
        if (dec.action === 'continue_task') {
          const target = candidateTasks.find((t) => t.id === dec.taskId);
          if (target) {
            await executeContinue(target, dec.subAction, dec.instruction, routerTrace);
            return;
          }
        }
        if (dec.action === 'create_task') {
          shouldCreateTask = true;
          routedProjectId = dec.projectId && activeProjects.some((p) => p.id === dec.projectId) ? dec.projectId : (routedProjectId ?? null);
          routedTitle = dec.title || routedTitle;
          if (dec.clarifiedGoal) routedGoal = dec.clarifiedGoal;
          if (dec.workerProfile) routedWorkerProfile = dec.workerProfile;
          if (dec.executionMode) routedExecutionMode = dec.executionMode;
        } else {
          const recentUnmerged = findRecentUnmergedDeliveryTask(priorEvents, candidateTasks, nowMs);
          if (recentUnmerged && (body.mode === 'task' || FOLLOWUP_HINT_RE.test(rawText) || Boolean(suppliedDirAtCreate))) {
            routerTrace = {
              ...routerTrace,
              overriddenBy: body.mode === 'task' ? 'force_task_followup_reopen' : 'heuristic_followup_reopen',
              finalAction: 'continue_task',
            };
            await executeContinue(recentUnmerged, 'reopen_unmerged', text, routerTrace);
            return;
          }
          if (body.mode === 'task' || ACTIONABLE_RE.test(rawText) || (Boolean(stage0.matchedProjectId) && attachments.length > 0)) {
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
        const recentUnmerged = findRecentUnmergedDeliveryTask(priorEvents, candidateTasks, nowMs);
        if (recentUnmerged && (body.mode === 'task' || FOLLOWUP_HINT_RE.test(rawText) || Boolean(suppliedDirAtCreate))) {
          routerTrace = {
            ...routerTrace,
            stage: 'heuristic',
            parseError: err instanceof Error ? err.message : String(err),
            overriddenBy: 'router_error_followup_reopen',
            finalAction: 'continue_task',
          };
          await executeContinue(recentUnmerged, 'reopen_unmerged', text, routerTrace);
          return;
        }
        if (body.mode === 'task' || ACTIONABLE_RE.test(text)) {
          shouldCreateTask = true;
          routerTrace = {
            ...routerTrace,
            stage: 'heuristic',
            parseError: err instanceof Error ? err.message : String(err),
            overriddenBy: body.mode === 'task' ? 'manual_force_task' : 'heuristic_actionable',
            finalAction: 'create_task',
          };
        }
      }
    } else {
      const recentUnmerged = findRecentUnmergedDeliveryTask(priorEvents, candidateTasks, nowMs);
      if (recentUnmerged && (body.mode === 'task' || FOLLOWUP_HINT_RE.test(rawText) || Boolean(suppliedDirAtCreate))) {
        routerTrace = {
          ...routerTrace,
          stage: 'heuristic',
          overriddenBy: body.mode === 'task' ? 'force_task_followup_reopen' : 'heuristic_followup_reopen',
          finalAction: 'continue_task',
        };
        await executeContinue(recentUnmerged, 'reopen_unmerged', text, routerTrace);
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

  const userEvId = `ev-${randomUUID().slice(0, 8)}`;
  deps.tasks.insertTimelineEvent({
    id: userEvId,
    taskId: null,
    runId: null,
    sourceChannel: 'web',
    externalMessageId: null,
    kind: 'user_message',
    content: text,
    steerConsumedByRunId: null,
    metadata: { routerTrace, routedTo: shouldCreateTask ? 'task' : 'chat', attachments },
    createdAt: now,
  });
  deps.sse.broadcast({ type: 'timeline_updated', eventId: userEvId, taskId: null });
  const webInbox = deps.alwaysOn?.enqueueInbox({ sourceChannel: 'web', eventType: 'user_message', batchKey: 'web:main', dedupeKey: userEvId, payload: { kind: 'user_message', text, mode: body.mode ?? 'auto', attachments: [] } });
  if (webInbox) deps.alwaysOn?.ackInboxBatch([webInbox.id]);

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
    const workspaceMode: Task['workspaceMode'] =
      suppliedDirAtCreate && !routedProjectId ? { kind: 'directory', targetPath: suppliedDirAtCreate } : { kind: 'none' };
    const task: Task = {
      id: taskId,
      projectId: routedProjectId,
      title: routedTitle,
      intent: text,
      clarifiedGoal: routedGoal,
      workspaceMode,
      workerProfile: routedWorkerProfile,
      executionMode: routedExecutionMode,
      executorId: execId,
      status: 'running',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: runId,
      createdAt: now,
      updatedAt: now,
    };
    deps.tasks.insertTask(task);
    deps.sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
    if (deps.runManager) void deps.runManager.startRun(task, runId, undefined, attachments);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ route: 'task', task, reply: null, routerTrace }));
    return;
  }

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
        .filter((e) => !e.taskId && (e.kind === 'user_message' || e.kind === 'assistant_reply'))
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

  const replyEvId = `ev-${randomUUID().slice(0, 8)}`;
  deps.tasks.insertTimelineEvent({
    id: replyEvId,
    taskId: null,
    runId: null,
    sourceChannel: 'web',
    externalMessageId: null,
    kind: 'assistant_reply',
    content: replyText,
    steerConsumedByRunId: null,
    metadata: { routerTrace, sourceUserText: text },
    createdAt: new Date().toISOString(),
  });
  deps.sse.broadcast({ type: 'timeline_updated', eventId: replyEvId, taskId: null });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ route: 'chat', reply: replyText, task: null, routerTrace }));
}
