import type { RoleProfileLoader } from '../domain/profile-loader.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import { tryHandleDeliveryFile, tryHandleTaskDelivery } from './routes-delivery-file.js';
import { tryHandleV23Routes } from './routes-v23.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { PEGAS_VERSION, ProjectSchema, type DesktopActivity } from '@pegas/contracts';
import type { PegasConfig } from '../config.js';
import type { BriefingService } from '../domain/briefing-service.js';
import { join } from 'node:path';
import { snapshotSkills } from '../domain/skill-store.js';
import { loadExternalMcpRegistry } from '../mcp/external-mcp-registry.js';
import { HttpError } from '../domain/errors.js';
import { PureRouterService } from '../domain/router-service.js';
import { saveUploadedAttachment, testTelegramConnection } from './upload-and-telegram.js';
import type { MemoryService } from '../domain/memory-service.js';
import type { SearchAndUsageService, UsageDimension } from '../domain/search-and-usage.js';
import type { SettingsService } from '../domain/settings-service.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import type { EmergencyStop } from '../domain/emergency-stop.js';
import { listCurrentPendingApprovals } from '../domain/approval-lock.js';
import { cuaDesktopOccupied } from '../mcp/cua-service.js';
import type { ExecutorRegistry } from '../executor/registry.js';
import type { RunManager } from '../executor/run-manager.js';
import type { TransactionManager } from '../storage/db.js';
import type { MemoryRepository } from '../storage/repositories/memory-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { decodeRouteParam, isAuthorized, readJson } from './http-utils.js';
import { handlePostMessage } from './routes-messages.js';
import { handleRoutingAnswer } from './routes-v3-answer.js';
import { confirmApprovalRedirect } from './routes-approval-redirect.js';
import { answerWorkerClarification } from './routes-worker-clarification.js';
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
  onScheduleWake?: () => void;
  alwaysOn?: AlwaysOnRepository;
  profiles?: RoleProfileLoader;
  watchdog?: TaskWatchdog;
  releaseId?: string | null;
  staged?: boolean;
  activate?: () => void;
  telegramIngressToken?: string;
  onDrainChange?: (draining: boolean) => void;
  activeBackgroundWork?: () => number;
  emergencyStop?: EmergencyStop;
}

const UPGRADE_CONTROL_PATHS = new Set(['/internal/upgrade-status', '/internal/drain', '/internal/resume']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOCAL_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

export function createApiServer(deps: ServerDeps): { server: Server; isDraining: () => boolean } {
  let staged = deps.staged ?? false;
  let draining = staged;
  let activeWrites = 0;
  const instanceId = randomUUID();
  const upgradeStatus = () => {
    const slots = deps.runManager?.getSlotStatus();
    const activeRuns = slots
      ? slots.activeRegular + slots.activeHumanEmergency + slots.queuedHuman + slots.queuedBackground
      : deps.tasks.listZombieRuns().length;
    return { instanceId, releaseId: deps.releaseId ?? null, pid: process.pid, draining, activeRuns, activeWrites,
      routingV3: Boolean(deps.config.piRpcBinary), activeBackground: deps.activeBackgroundWork?.() ?? 0 };
  };

  const routerQueue = { tail: Promise.resolve<unknown>(undefined) };
  const getRouterService = (): PureRouterService | null => {
    if (!deps.settings || !deps.ops) return null;
    return new PureRouterService(deps.settings.createRouterClient(), deps.ops, deps.config.memoryDir, routerQueue);
  };

  const server = createServer(async (req, res) => {
    let countedWrite = false;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const origin = req.headers.origin;
      if (origin && LOCAL_ORIGIN_RE.test(origin)) {
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('vary', 'Origin');
        res.setHeader('access-control-allow-headers', 'authorization, content-type');
        res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      }
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

      if (req.method === 'GET' && url.pathname === '/healthz') {
        const schemaVersion = deps.tx.currentSchemaVersion();
        const executorHealthy = await deps.executors.anyHealthy();
        const ok = schemaVersion >= 1 && executorHealthy;
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok, version: PEGAS_VERSION, schemaVersion, executorHealthy, draining, releaseId: deps.releaseId ?? null }));
        return;
      }

      if (!isAuthorized(req, deps.config.apiToken)) {
        throw new HttpError(401, 'unauthorized', 'Valid Bearer token required.');
      }

      if (UPGRADE_CONTROL_PATHS.has(url.pathname)) {
        const peer = req.socket.remoteAddress;
        if (peer !== '::1' && !peer?.replace(/^::ffff:/i, '').startsWith('127.')) {
          throw new HttpError(403, 'upgrade_loopback_required', 'Upgrade control requires a local loopback connection.');
        }
      }

      if (req.method === 'GET' && url.pathname === '/v1/ops/desktop-activity' && deps.ops) {
        if (draining) throw new HttpError(503, 'server_draining', 'Desktop activity is unavailable while the server drains.');
        const activity: DesktopActivity = {
          runningTasks: deps.tasks.countRunningTasks(),
          pendingApprovals: listCurrentPendingApprovals(deps.tasks, deps.ops).length,
          cuaOccupied: cuaDesktopOccupied(deps.ops),
        };
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(activity));
        return;
      }

      if (url.pathname === '/v1/ops/emergency-stop' && deps.emergencyStop && (req.method === 'GET' || req.method === 'POST')) {
        if (staged && req.method === 'POST') {
          throw new HttpError(503, 'release_staged', '候选尚未接管，暂不能修改全局急停状态。');
        }
        const status = req.method === 'POST' ? deps.emergencyStop.stop() : deps.emergencyStop.status();
        res.writeHead(req.method === 'POST' && status.phase === 'stopping' ? 202 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...status, cuaOccupied: Boolean(deps.ops && cuaDesktopOccupied(deps.ops)) }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/internal/upgrade-status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(upgradeStatus()));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/internal/drain') {
        if (!draining) {
          draining = true;
          deps.onDrainChange?.(true);
          deps.sse.closeAll();
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(upgradeStatus()));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/internal/resume') {
        const body = await readJson(req) as { instanceId?: string } | null;
        if (body?.instanceId !== instanceId) throw new HttpError(409, 'instance_changed', 'Service instance changed.');
        if (staged) {
          try {
            if (!deps.activate) throw new Error('Staged release has no activation handler.');
            deps.activate();
          } catch {
            throw new HttpError(409, 'release_activation_unconfirmed', '候选激活尚未确认，服务保持排空。');
          }
          staged = false;
        }
        if (draining) {
          draining = false;
          deps.onDrainChange?.(false);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(upgradeStatus()));
        return;
      }

      if (req.method && WRITE_METHODS.has(req.method)) {
        if (draining) throw new HttpError(503, 'server_draining', 'Server is draining and not accepting write requests.');
        countedWrite = true;
        activeWrites += 1;
      }

      if (req.method === 'GET' && url.pathname === '/v1/sse') {
        if (draining) {
          throw new HttpError(503, 'server_draining', 'Server is draining and not accepting SSE connections.');
        }
        deps.sse.add(res);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/settings' && deps.settings) {
        const execIds = deps.executors.listIds();
        const execHealth = await Promise.all(execIds.map(async (id) => ({ id, ...(await deps.executors.get(id).healthCheck()) })));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ settings: deps.settings.getPublic(), executors: execHealth, routingV3: Boolean(deps.config.piRpcBinary) }));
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

      if (await tryHandleV23Routes(req, res, url, { alwaysOn: deps.alwaysOn, profiles: deps.profiles, ops: deps.ops, runManager: deps.runManager, tasks: deps.tasks, sse: deps.sse, watchdog: deps.watchdog, onScheduleWake: deps.onScheduleWake, readJson })) return;
      if (tryHandleTaskDelivery(req, res, url, deps)) return;
      if (await tryHandleDeliveryFile(req, res, url, deps)) return;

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
          const attachment = saveUploadedAttachment(deps.config.inboxFilesDir, body, deps.config.piRpcBinary ? deps.ops : undefined);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ attachment }));
        } catch (err) {
          throw new HttpError(400, 'upload_error', err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/timeline') {
        const rawLimit = Number(url.searchParams.get('limit') ?? '');
        const before = url.searchParams.get('before')?.trim() || undefined;
        const beforeId = url.searchParams.get('beforeId')?.trim() || undefined;
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 80;
        const page = deps.tasks.listConversationTimelinePage(limit, before, beforeId);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(page));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/messages') {
        await handlePostMessage(req, res, deps, readJson, getRouterService);
        return;
      }

      const routingAnswer = /^\/v1\/messages\/clarifications\/([^/]+)\/resolve$/.exec(url.pathname);
      if (req.method === 'POST' && routingAnswer?.[1]) {
        await handleRoutingAnswer(req, res, deps, decodeRouteParam(routingAnswer[1], 'clarificationId'), await readJson(req));
        return;
      }

      const approvalRedirect = /^\/v1\/messages\/approval-redirects\/([^/]+)\/resolve$/.exec(url.pathname);
      if (req.method === 'POST' && approvalRedirect?.[1]) {
        confirmApprovalRedirect(req, res, deps, decodeRouteParam(approvalRedirect[1], 'proposalId'), await readJson(req));
        return;
      }

      const workerClarification = /^\/v1\/messages\/worker-clarifications\/([^/]+)\/resolve$/.exec(url.pathname);
      if (req.method === 'POST' && workerClarification?.[1]) {
        answerWorkerClarification(req, res, deps, decodeRouteParam(workerClarification[1], 'clarificationId'), await readJson(req));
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
        const project = deps.projects.upsert(parsed.data);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ project }));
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

      if (req.method === 'GET' && url.pathname === '/v1/skills') {
        const skillsDir = join(deps.config.homeDir, 'skills');
        const snapshots = snapshotSkills(deps.config.homeDir);
        const skills = snapshots.map((s) => {
          const descMatch = /^description:\s*(.+)$/m.exec(s.text.slice(0, 2048));
          const description = descMatch?.[1]?.trim().replace(/^['"]|['"]$/g, '') ?? '';
          return { name: s.name, description, location: s.location ?? join(skillsDir, s.name, 'SKILL.md'), content: s.text };
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ skills, skillsDir }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/mcp') {
        const registry = loadExternalMcpRegistry(deps.config.homeDir);
        const servers = [...registry.servers.values()].map((srv) => ({
          id: srv.id,
          transport: srv.transport.kind,
          builtin: Boolean(srv.config.builtin),
          taintsRun: Boolean(srv.config.taintsRun),
          exclusiveResource: srv.config.exclusiveResource ?? 'none',
          description: srv.config.description ?? '',
          readTools: srv.config.readTools,
          writeTools: srv.config.writeTools,
        }));
        const capabilities = deps.ops ? deps.ops.listCapabilities() : [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ servers, capabilities, registryPath: join(deps.config.homeDir, 'registry.yaml') }));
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
    } finally {
      if (countedWrite) activeWrites -= 1;
    }
  });

  return { server, isDraining: () => draining };
}
