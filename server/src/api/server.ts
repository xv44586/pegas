import type { RoleProfileLoader } from '../domain/profile-loader.js';
import type { LocalMcpHub } from '../mcp/mcp-hub.js';
import type { DeskRunner } from '../domain/desk-runner.js';
import type { DeskWatcher } from '../domain/desk-watcher.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { DeskRepository } from '../storage/repositories/desk-repo.js';
import { tryHandleV23Routes } from './routes-v23.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { PEGAS_VERSION, ProjectSchema, type Task } from '@pegas/contracts';
import type { PegasConfig } from '../config.js';
import type { BriefingService } from '../domain/briefing-service.js';
import { HttpError } from '../domain/errors.js';
import { runStage0Router } from '../domain/router.js';
import { PureRouterService, type RouterTrace } from '../domain/router-service.js';
import { saveUploadedAttachment, testTelegramConnection, type UploadedAttachment } from './upload-and-telegram.js';
import type { MemoryService } from '../domain/memory-service.js';
import type { SearchAndUsageService, UsageDimension } from '../domain/search-and-usage.js';
import type { SettingsService } from '../domain/settings-service.js';
import type { ExecutorRegistry } from '../executor/registry.js';
import type { RunManager } from '../executor/run-manager.js';
import type { TransactionManager } from '../storage/db.js';
import type { MemoryRepository } from '../storage/repositories/memory-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { handleExtendedRoutes } from './routes-tasks.js';
import type { SseHub } from './sse-hub.js';

export interface ServerDeps {
  config: PegasConfig;
  tx: TransactionManager;
  projects: ProjectRepository;
  tasks: TaskRepository;
  memories?: MemoryRepository;
  memoryService?: MemoryService;
  ops?: OpsRepository;
  settings?: SettingsService;
  briefing?: BriefingService;
  searchAndUsage?: SearchAndUsageService;
  executors: ExecutorRegistry;
  runManager?: RunManager;
  sse: SseHub;
  onTelegramConfigChanged?: () => void;
  alwaysOn?: AlwaysOnRepository;
  profiles?: RoleProfileLoader;
  mcpHub?: LocalMcpHub;
  deskRepo?: DeskRepository;
  deskWatcher?: DeskWatcher;
  deskRunner?: DeskRunner;
}

function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match?.[1]) return false;
  const a = Buffer.from(match[1]);
  const b = Buffer.from(expectedToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > maxBytes) {
      req.destroy();
      throw new HttpError(413, 'payload_too_large', 'Request body exceeds 1MB limit.');
    }
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Malformed JSON body.');
  }
}

export function createApiServer(deps: ServerDeps): { server: Server; isDraining: () => boolean } {
  let draining = false;

  let sharedRouter: PureRouterService | null = null;
  let sharedRouterKey = '';
  const getRouterService = (): PureRouterService | null => {
    if (!deps.settings || !deps.ops) return null;
    const active = deps.settings.getActiveProvider('router');
    const key = `${active.profile.id}:${active.profile.protocol}:${active.model}:${active.profile.baseUrl}:${active.profile.apiKey.length}:${active.profile.authMode ?? ''}`;
    if (!sharedRouter || sharedRouterKey !== key) {
      sharedRouter = new PureRouterService(deps.settings.createRouterClient(), deps.ops, deps.config.memoryDir);
      sharedRouterKey = key;
    }
    return sharedRouter;
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const origin = req.headers.origin;
      if (origin && (origin === 'null' || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin) || origin.startsWith('file://'))) {
        res.setHeader('access-control-allow-origin', origin === 'null' ? '*' : origin);
        res.setHeader('access-control-allow-headers', 'authorization, content-type');
        res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
      }
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

      if (req.method === 'GET' && url.pathname === '/healthz') {
        const schemaVersion = deps.tx.currentSchemaVersion();
        const executorHealthy = await deps.executors.anyHealthy();
        const ok = schemaVersion >= 1 && executorHealthy;
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok, version: PEGAS_VERSION, schemaVersion, executorHealthy, draining }));
        return;
      }

      if (!isAuthorized(req, deps.config.apiToken)) {
        throw new HttpError(401, 'unauthorized', 'Valid Bearer token required.');
      }

      if (req.method === 'POST' && url.pathname === '/internal/drain') {
        draining = true;
        const activeRuns = deps.runManager?.activeCount() ?? deps.tasks.listZombieRuns().length;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ draining: true, activeRuns }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/sse') {
        deps.sse.add(res);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/settings' && deps.settings) {
        const execIds = deps.executors.listIds();
        const execHealth = await Promise.all(execIds.map(async (id) => ({ id, ...(await deps.executors.get(id).healthCheck()) })));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ settings: deps.settings.getPublic(), executors: execHealth }));
        return;
      }

      if (req.method === 'PUT' && url.pathname === '/v1/settings' && deps.settings) {
        const body = (await readJson(req)) as Parameters<typeof deps.settings.update>[0];
        try {
          const updated = deps.settings.update(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ settings: updated }));
        } catch (err) {
          throw new HttpError(400, 'invalid_settings', err instanceof Error ? err.message : 'Invalid settings');
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/settings/test-llm' && deps.settings) {
        const body = (await readJson(req)) as Parameters<typeof deps.settings.testConnection>[0];
        const result = await deps.settings.testConnection(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/settings/fetch-models' && deps.settings) {
        const body = (await readJson(req)) as Parameters<typeof deps.settings.fetchModels>[0];
        const result = await deps.settings.fetchModels(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      if (await tryHandleV23Routes(req, res, url, { alwaysOn: deps.alwaysOn, profiles: deps.profiles, mcpHub: deps.mcpHub, artifactsDir: deps.config.artifactsDir, deskRepo: deps.deskRepo, deskWatcher: deps.deskWatcher, deskRunner: deps.deskRunner, ops: deps.ops, executors: deps.executors, runManager: deps.runManager, projects: deps.projects, tasks: deps.tasks, settings: deps.settings, sse: deps.sse, readJson })) {
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/settings/telegram') {
        if (!deps.settings) throw new HttpError(503, 'unavailable', 'Settings service unavailable.');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ telegram: deps.settings.getTelegramPublic() }));
        return;
      }

      if (req.method === 'PUT' && url.pathname === '/v1/settings/telegram') {
        if (!deps.settings) throw new HttpError(503, 'unavailable', 'Settings service unavailable.');
        const body = (await readJson(req)) as Record<string, unknown>;
        const telegram = deps.settings.updateTelegram(body);
        deps.onTelegramConfigChanged?.();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ telegram }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/settings/telegram/test') {
        if (!deps.settings) throw new HttpError(503, 'unavailable', 'Settings service unavailable.');
        const body = (await readJson(req)) as { botToken?: string; allowedUserId?: string; proxyUrl?: string; apiBaseUrl?: string };
        const result = await testTelegramConnection(deps.settings, body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/uploads') {
        const body = (await readJson(req, 32 * 1024 * 1024)) as { filename?: string; mimeType?: string; base64?: string };
        try {
          const attachment = saveUploadedAttachment(deps.config.inboxFilesDir, body);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ attachment }));
        } catch (err) {
          throw new HttpError(400, 'upload_error', err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/timeline') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ events: deps.tasks.listTimelineEvents(100) }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/messages') {
        const body = (await readJson(req)) as { text?: string; mode?: 'auto' | 'chat' | 'task'; attachments?: UploadedAttachment[] };
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        const rawText = (body.text ?? '').trim();
        if (!rawText && attachments.length === 0) throw new HttpError(400, 'validation_error', 'Message text or attachment is required.');
        const attNote = attachments.length > 0 ? `\n[附件] ${attachments.map((a) => `${a.originalName} (${a.path})`).join(', ')}` : '';
        const text = (rawText || `请处理我上传的附件：${attachments.map((a) => a.originalName).join(', ')}`) + attNote;

        const now = new Date().toISOString();
        const priorEvents = deps.tasks.listTimelineEvents(12);
        const activeProjects = deps.projects.listActive();
        const activeTasks = deps.tasks.listActiveTasks();
        const stage0 = runStage0Router({ text }, activeProjects, activeTasks);

        const recentMsgs = priorEvents.map((e) => {
          const role = e.kind === 'user_message' ? '[用户]' : e.kind === 'delivery_card' ? '[任务交付]' : '[助手]';
          return `${role} ${e.content.slice(0, 220)}`;
        });

        let shouldCreateTask = body.mode === 'task' || Boolean(stage0.explicitProjectId) || stage0.decision?.action === 'create_task';
        let routedProjectId: string | null = stage0.matchedProjectId ?? null;
        let routedTitle = text.slice(0, 60);
        let routedGoal = text;
        let routedWorkerProfile: string = stage0.decision?.action === 'create_task' ? stage0.decision.workerProfile : 'general';
        let routedExecutionMode: Task['executionMode'] = stage0.decision?.action === 'create_task' ? stage0.decision.executionMode : 'standard';
        let routerTrace: RouterTrace = {
          stage: body.mode && body.mode !== 'auto' ? 'manual' : 0,
          systemPrompt: body.mode === 'task' ? 'Manual override: force task' : body.mode === 'chat' ? 'Manual override: force chat' : 'Stage 0 deterministic router',
          userPrompt: text,
          rawResponse: JSON.stringify({ mode: body.mode ?? 'auto', explicitProjectId: routedProjectId }),
          decision: shouldCreateTask
            ? {
                action: 'create_task',
                projectId: routedProjectId,
                title: routedTitle,
                needsClarification: false,
                clarificationQuestions: [],
                clarifiedGoal: text,
                workspaceHint: { kind: 'none' },
                workerProfile: routedWorkerProfile,
                executionMode: 'standard',
                preferredCore: 'auto',
                suggestedSkills: [],
                upstreamTaskIds: [],
                confidence: 1,
              }
            : { action: 'route_to_chat', confidence: 1 },
        };

        if (!shouldCreateTask && body.mode !== 'chat') {
          const actionableRe = /(帮我|我想|我要|需要|增加|新增|添加|加上|修改|修复|重构|优化|改进|改成|改为|调整|合并|统计|实现|支持|展示|显示|升级|编写|写一个|创建|删除|运行|执行|测试|抓取|搜索|下载|查看文件|读取|目录|代码|报错|bug|定时|提醒|记住|保存记忆|排查|分析项目|git|shell|终端|脚本)/i;
          const activeRouter = deps.settings?.getActiveProvider('router');
          const hasLlm = Boolean(deps.settings && deps.ops && activeRouter && (activeRouter.profile.apiKey || activeRouter.profile.baseUrl.includes('127.0.0.1') || activeRouter.profile.baseUrl.includes('localhost')));
          if (hasLlm && deps.settings && deps.ops) {
            try {
              const routerSvc = getRouterService()!;
              const outcome = await routerSvc.enqueueRoute({ text }, activeProjects, activeTasks, recentMsgs);
              routerTrace = outcome.trace;
              const dec = outcome.kind === 'decision' ? outcome.decision : outcome.candidateDecision;
              if (dec.action === 'create_task') {
                shouldCreateTask = true;
                routedProjectId = dec.projectId && activeProjects.some((p) => p.id === dec.projectId) ? dec.projectId : (stage0.matchedProjectId ?? null);
                routedTitle = dec.title || routedTitle;
                if (dec.clarifiedGoal) routedGoal = dec.clarifiedGoal;
                if (dec.workerProfile) routedWorkerProfile = dec.workerProfile;
                if (dec.executionMode) routedExecutionMode = dec.executionMode;
              } else if (dec.action === 'continue_task' && activeTasks.some((t) => t.id === dec.taskId)) {
                const userEvId = `ev-${randomUUID().slice(0, 8)}`;
                deps.tasks.insertTimelineEvent({
                  id: userEvId, taskId: dec.taskId, runId: null, sourceChannel: 'web', externalMessageId: null,
                  kind: 'user_message', content: text, steerConsumedByRunId: null, metadata: { routerTrace }, createdAt: now,
                });
                deps.sse.broadcast({ type: 'timeline_updated', eventId: userEvId, taskId: dec.taskId });
                await deps.runManager?.steer(dec.taskId, dec.instruction);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ route: 'task', task: deps.tasks.getTask(dec.taskId), reply: null, routerTrace }));
                return;
              } else if (actionableRe.test(rawText) || (Boolean(stage0.matchedProjectId) && attachments.length > 0)) {
                shouldCreateTask = true;
                if (stage0.matchedProjectId && !routedProjectId) routedProjectId = stage0.matchedProjectId;
                if (routedWorkerProfile === 'general' && stage0.matchedProjectId) routedWorkerProfile = 'coding';
              }
            } catch {
              if (actionableRe.test(text)) {
                shouldCreateTask = true;
                routerTrace = { ...routerTrace, stage: 'heuristic' };
              }
            }
          } else if (actionableRe.test(rawText) || (Boolean(stage0.matchedProjectId) && attachments.length > 0)) {
            shouldCreateTask = true;
            if (routedWorkerProfile === 'general' && stage0.matchedProjectId) routedWorkerProfile = 'coding';
            routerTrace = { ...routerTrace, stage: 'heuristic' };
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
          const task: Task = {
            id: taskId,
            projectId: routedProjectId,
            title: routedTitle,
            intent: text,
            clarifiedGoal: routedGoal,
            workspaceMode: { kind: 'none' },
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
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/projects') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ projects: deps.projects.listActive() }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/projects') {
        const body = await readJson(req);
        const parsed = ProjectSchema.safeParse(body);
        if (!parsed.success) throw new HttpError(400, 'validation_error', parsed.error.issues[0]?.message ?? 'Invalid project payload.');
        deps.projects.upsert(parsed.data);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ project: parsed.data }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/tasks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ tasks: deps.tasks.listTasks(50) }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/briefing' && deps.briefing) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ briefing: deps.briefing.buildDailyBriefing() }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/usage' && deps.searchAndUsage) {
        const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') ?? '7')));
        const dim = (url.searchParams.get('dim') ?? 'project') as UsageDimension;
        const sinceIso = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ rows: deps.searchAndUsage.aggregateUsage(sinceIso, dim) }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/search' && deps.searchAndUsage) {
        const q = url.searchParams.get('q') ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ hits: deps.searchAndUsage.globalSearch(q, 20) }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/capabilities' && deps.ops) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: deps.ops.listCapabilities() }));
        return;
      }

      if (await handleExtendedRoutes(req, res, url, deps, readJson)) {
        return;
      }

      throw new HttpError(404, 'not_found', 'Endpoint not found.');
    } catch (err) {
      if (err instanceof HttpError) {
        res.writeHead(err.statusCode, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err.code, message: err.message }));
        return;
      }
      console.error('[pegas-v2] unhandled error:', err);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal_error', message: 'Internal server error.' }));
    }
  });

  return { server, isDraining: () => draining };
}