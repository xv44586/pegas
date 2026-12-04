import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AutomationDispatchModeSchema,
  BridgeHandbackInputSchema,
  ResolveProfileDefaultInputSchema,
  ScheduleFollowUpToolInputSchema,
  UpdateProfileInputSchema,
} from '@pegas/contracts';
import type { DeskRunner } from '../domain/desk-runner.js';
import type { DeskWatcher } from '../domain/desk-watcher.js';
import { HttpError } from '../domain/errors.js';
import { executeWorkerHandback } from '../domain/handback-service.js';
import type { RoleProfileLoader } from '../domain/profile-loader.js';
import type { SettingsService } from '../domain/settings-service.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import { buildWaitingQueue } from '../domain/waiting-queue.js';
import type { ExecutorRegistry } from '../executor/registry.js';
import type { RunManager } from '../executor/run-manager.js';
import type { LocalMcpHub } from '../mcp/mcp-hub.js';
import { EphemeralTeamBus } from '../mcp/team-bus-mcp.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { DeskRepository } from '../storage/repositories/desk-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { handleMcpHubHttp, handleTeamBusHttp } from './mcp-http.js';
import { tryHandleDeskRoutes } from './routes-desk.js';
import { tryHandleInboxRoutes } from './routes-inbox.js';
import { tryHandleWatchdogRoutes } from './routes-watchdog.js';
import type { SseHub } from './sse-hub.js';

export interface V23RouteDeps {
  alwaysOn?: AlwaysOnRepository;
  profiles?: RoleProfileLoader;
  mcpHub?: LocalMcpHub;
  artifactsDir?: string;
  deskRepo?: DeskRepository;
  deskWatcher?: DeskWatcher;
  deskRunner?: DeskRunner;
  ops?: OpsRepository;
  executors?: ExecutorRegistry;
  runManager?: RunManager;
  projects?: ProjectRepository;
  tasks?: TaskRepository;
  settings?: SettingsService;
  sse?: SseHub;
  watchdog?: TaskWatchdog;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
}

const TEAM_BUS_TOOLS = [
  { name: 'team_list_tasks', description: 'List shared tasks in ephemeral run team bus.' },
  { name: 'team_claim_task', description: 'Claim an open team task by taskId and member.' },
  { name: 'team_complete_task', description: 'Mark a claimed team task done with result.' },
  { name: 'team_send_message', description: 'Send a team inbox message (max 3 review rounds).' },
  { name: 'team_read_inbox', description: 'Read inbox messages for a team member.' },
];

export async function tryHandleV23Routes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: V23RouteDeps,
): Promise<boolean> {
  // Streamable HTTP MCP Hub: POST /mcp/hub/:runId
  const mcpMatch = /^\/mcp\/hub\/([^/]+)$/.exec(url.pathname);
  if (mcpMatch?.[1] && deps.mcpHub) {
    const body = req.method === 'POST' ? await deps.readJson(req) : null;
    await handleMcpHubHttp(req, res, mcpMatch[1], body, deps.mcpHub);
    return true;
  }

  // Streamable HTTP Ephemeral Team Bus: POST /mcp/team/:runId
  const teamMatch = /^\/mcp\/team\/([^/]+)$/.exec(url.pathname);
  if (teamMatch?.[1] && deps.artifactsDir) {
    const runId = teamMatch[1];
    const taskId = url.searchParams.get('taskId') ?? runId;
    const bus = new EphemeralTeamBus(deps.artifactsDir, taskId, runId);
    const body = req.method === 'POST' ? await deps.readJson(req) : null;
    await handleTeamBusHttp(req, res, body, {
      listTools: () => TEAM_BUS_TOOLS,
      invokeTool: (name, args) => {
        if (name === 'team_list_tasks') return { ok: true, data: bus.listTasks() };
        if (name === 'team_claim_task') {
          const r = bus.claimTask(String(args.taskId ?? ''), String(args.member ?? 'worker'));
          return r.ok ? { ok: true, data: r.task } : { ok: false, error: r.reason };
        }
        if (name === 'team_complete_task') {
          const ok = bus.completeTask(String(args.taskId ?? ''), String(args.result ?? ''));
          return ok ? { ok: true } : { ok: false, error: 'Task not found' };
        }
        if (name === 'team_send_message') {
          const r = bus.sendMessage({
            from: String(args.from ?? 'lead'),
            to: String(args.to ?? 'worker'),
            round: Number(args.round ?? 1),
            text: String(args.text ?? ''),
          });
          return r.ok ? { ok: true } : { ok: false, error: r.reason };
        }
        if (name === 'team_read_inbox') return { ok: true, data: bus.readInbox(String(args.member ?? 'worker')) };
        return { ok: false, error: `Unknown team tool: ${name}` };
      },
    });
    return true;
  }

  // File-based Role Profiles (~/.pegas/profiles/*.md) with v2.5 base version tracking
  if (req.method === 'GET' && url.pathname === '/v1/profiles' && deps.profiles) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ profiles: deps.profiles.listDetailed() }));
    return true;
  }

  const profUpdateMatch = /^\/v1\/profiles\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'PUT' && profUpdateMatch?.[1] && deps.profiles) {
    const parsed = UpdateProfileInputSchema.safeParse(await deps.readJson(req));
    if (!parsed.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid profile content' }));
      return true;
    }
    try {
      const profile = deps.profiles.saveOverride(profUpdateMatch[1], parsed.data.content);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ profile }));
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Failed to save profile' }));
    }
    return true;
  }

  const profResolveMatch = /^\/v1\/profiles\/([^/]+)\/resolve-default$/.exec(url.pathname);
  if (req.method === 'POST' && profResolveMatch?.[1] && deps.profiles) {
    const parsed = ResolveProfileDefaultInputSchema.safeParse(await deps.readJson(req));
    if (!parsed.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid action' }));
      return true;
    }
    try {
      const profile = deps.profiles.resolveDefaultUpdate(profResolveMatch[1], parsed.data.action);
      if (!profile) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Built-in profile not found' }));
        return true;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ profile }));
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid profile ID' }));
    }
    return true;
  }

  // v2.5 Worker Slot Status (3 regular + 1 human reserved slot)
  if (req.method === 'GET' && url.pathname === '/v1/ops/slots' && deps.runManager) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ slots: deps.runManager.getSlotStatus() }));
    return true;
  }

  // v2.5 Observe mode "would accept" audit logs
  if (req.method === 'GET' && url.pathname === '/v1/ops/observe-logs' && deps.ops) {
    const rawKind = url.searchParams.get('sourceKind');
    const sourceKind = rawKind === 'schedule' || rawKind === 'desk' || rawKind === 'webhook' ? rawKind : undefined;
    const rawLimit = Number(url.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 50;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ logs: deps.ops.listObserveAuditLogs(limit, sourceKind) }));
    return true;
  }

  // v2.5 Schedules list & dispatch_mode switcher (off | observe | auto)
  if (req.method === 'GET' && url.pathname === '/v1/schedules' && deps.ops) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ schedules: deps.ops.listSchedules(50) }));
    return true;
  }
  const schedModeMatch = /^\/v1\/schedules\/([^/]+)\/mode$/.exec(url.pathname);
  if (req.method === 'PUT' && schedModeMatch?.[1] && deps.ops) {
    const body = (await deps.readJson(req)) as { dispatchMode?: unknown };
    const parsed = AutomationDispatchModeSchema.safeParse(body?.dispatchMode);
    if (!parsed.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'dispatchMode must be off, observe, or auto.' }));
      return true;
    }
    const ok = deps.ops.updateScheduleDispatchMode(schedModeMatch[1], parsed.data);
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { ok: true, dispatchMode: parsed.data } : { error: 'Schedule not found' }));
    return true;
  }

  // v2.5 Worker Handback HTTP endpoint (mirrors Local Bridge POST /bridge/handback)
  const handbackMatch = /^\/v1\/tasks\/([^/]+)\/handback$/.exec(url.pathname);
  if (req.method === 'POST' && handbackMatch?.[1] && deps.projects && deps.tasks && deps.sse) {
    if (!deps.tasks.getTask(handbackMatch[1])) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Task not found' }));
      return true;
    }
    const raw = (await deps.readJson(req)) as Record<string, unknown>;
    const parsed = BridgeHandbackInputSchema.safeParse({ ...raw, taskId: handbackMatch[1] });
    if (!parsed.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid handback payload' }));
      return true;
    }
    const result = await executeWorkerHandback(
      { projects: deps.projects, tasks: deps.tasks, ops: deps.ops, settings: deps.settings, executors: deps.executors, runManager: deps.runManager, sse: deps.sse },
      parsed.data,
    );
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result }));
    return true;
  }

  // Schedule an agent follow-up timer (kind = 'follow_up')
  if (req.method === 'POST' && url.pathname === '/v1/followups' && deps.alwaysOn) {
    const raw = await deps.readJson(req);
    const parsed = ScheduleFollowUpToolInputSchema.safeParse(raw);
    if (!parsed.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid follow-up input.' }));
      return true;
    }
    const created = deps.alwaysOn.scheduleFollowUp(parsed.data);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ followUp: created }));
    return true;
  }

  // Unified /waiting queue: GET /v1/ops/waiting & POST /v1/ops/waiting/cancel
  if (req.method === 'GET' && url.pathname === '/v1/ops/waiting' && deps.tasks) {
    const queue = buildWaitingQueue({ tasks: deps.tasks, ops: deps.ops, alwaysOn: deps.alwaysOn });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(queue));
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/v1/ops/waiting/cancel') {
    const body = (await deps.readJson(req)) as { kind?: string; id?: string; expectedRunId?: string | null };
    const kind = body?.kind;
    const id = typeof body?.id === 'string' ? body.id.trim() : '';
    if (!id || !['approval', 'continuation', 'schedule', 'outbox'].includes(String(kind))) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'kind (approval|continuation|schedule|outbox) and id are required.' }));
      return true;
    }
    let cancelled = false;
    if (kind === 'approval' && deps.ops && deps.tasks) {
      const { ops, tasks } = deps;
      const rejected = ops.inTransaction(() => {
        const approval = ops.listPendingApprovals().find((item) => item.id === id);
        if (!approval) return null;
        const task = tasks.getTask(approval.taskId);
        if (approval.actionKind === 'budget_override' || !tasks.getCurrentParkedRun(task, approval.runId, 'waiting_approval')) {
          throw new HttpError(409, 'approval_run_changed', '任务已离开此审批轮次，请刷新后查看。');
        }
        const resolved = ops.resolveApproval(id, 'rejected', 'Cancelled from /waiting queue');
        if (!resolved) return null;
        tasks.finishRun(resolved.runId, 'cancelled', null, resolved.resolutionNote);
        tasks.updateTaskStatus(resolved.taskId, 'cancelled');
        deps.deskRepo?.resolveApprovalSnapshot(resolved.runId, 'rejected', resolved.resolutionNote);
        return resolved;
      });
      if (rejected) {
        cancelled = true;
        deps.sse?.broadcast({ type: 'task_updated', taskId: rejected.taskId, status: 'cancelled' });
      }
    } else if (kind === 'continuation' && deps.tasks) {
      const task = deps.tasks.getTask(id);
      if (task) {
        const expectedRunId = body.expectedRunId === undefined ? task.activeRunId : body.expectedRunId;
        if (task.status !== 'waiting_continue' || task.activeRunId !== expectedRunId) {
          throw new HttpError(409, 'budget_decision_changed', '事项已离开此预算暂停轮次，请刷新后查看。');
        }
        if (deps.runManager) {
          await deps.runManager.cancel(id, 'cancelled', { expectedRunId, requireWaitingContinuation: true });
        } else {
          deps.ops?.expireBudgetContinuation(id);
          deps.tasks.updateTaskStatus(id, 'cancelled');
          deps.sse?.broadcast({ type: 'task_updated', taskId: id, status: 'cancelled' });
        }
        cancelled = true;
      }
    } else if (kind === 'schedule' && deps.ops) {
      cancelled = deps.ops.cancelSchedule(id);
    } else if (kind === 'outbox' && deps.alwaysOn) {
      cancelled = deps.alwaysOn.cancelOutboxMessage(id);
    }
    res.writeHead(cancelled ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: cancelled, kind, id }));
    return true;
  }

  // Past Messages digest (for anti-repeat verification)
  if (req.method === 'GET' && url.pathname === '/v1/outbox/past' && deps.alwaysOn) {
    const taskId = url.searchParams.get('taskId');
    const items = deps.alwaysOn.listPastMessageDigests(15, taskId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items }));
    return true;
  }

  if (await tryHandleInboxRoutes(req, res, url, { alwaysOn: deps.alwaysOn, sse: deps.sse, readJson: deps.readJson })) {
    return true;
  }

  if (await tryHandleWatchdogRoutes(req, res, url, { watchdog: deps.watchdog, tasks: deps.tasks })) {
    return true;
  }

  if (await tryHandleDeskRoutes(req, res, url, { deskRepo: deps.deskRepo, deskWatcher: deps.deskWatcher, deskRunner: deps.deskRunner, readJson: deps.readJson })) {
    return true;
  }

  return false;
}
