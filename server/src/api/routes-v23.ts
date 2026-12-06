import { randomUUID } from 'node:crypto';
import { nextCronRun, normalizeScheduleInstant } from '../scheduler/schedule-time.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AutomationDispatchModeSchema,
  ResolveProfileDefaultInputSchema,
  ScheduleFollowUpToolInputSchema,
  UpdateProfileInputSchema,
} from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import type { RoleProfileLoader } from '../domain/profile-loader.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import { buildWaitingQueue } from '../domain/waiting-queue.js';
import type { RunManager } from '../executor/run-manager.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { tryHandleInboxRoutes } from './routes-inbox.js';
import { tryHandleWatchdogRoutes } from './routes-watchdog.js';
import { decodeRouteParam } from './http-utils.js';
import type { SseHub } from './sse-hub.js';

export interface V23RouteDeps {
  alwaysOn?: AlwaysOnRepository;
  profiles?: RoleProfileLoader;
  ops?: OpsRepository;
  runManager?: RunManager;
  tasks?: TaskRepository;
  sse?: SseHub;
  watchdog?: TaskWatchdog;
  onScheduleWake?: () => void;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
}

export async function tryHandleV23Routes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: V23RouteDeps,
): Promise<boolean> {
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
  if (req.method === 'GET' && url.pathname === '/v1/ops/logs' && deps.sse) {
    const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '40', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(40, rawLimit)) : 40;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ bootId: deps.sse.bootId, logs: deps.sse.getRecentLogs(limit) }));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/ops/slots' && deps.runManager) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ slots: deps.runManager.getSlotStatus() }));
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/v1/schedules' && deps.ops) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ schedules: deps.ops.listSchedules(50) }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/v1/schedules' && deps.ops) {
    const body = (await deps.readJson(req)) as {
      title?: unknown;
      prompt?: unknown;
      cron?: unknown;
      runAt?: unknown;
      until?: unknown;
      projectId?: unknown;
      timezone?: unknown;
    };
    const prompt = typeof body?.prompt === 'string' && body.prompt.trim()
      ? body.prompt.trim()
      : typeof body?.title === 'string' ? body.title.trim() : '';
    const title = typeof body?.title === 'string' && body.title.trim() ? body.title.trim() : prompt.slice(0, 60);
    const cron = typeof body?.cron === 'string' && body.cron.trim() ? body.cron.trim() : null;
    const runAtRaw = typeof body?.runAt === 'string' && body.runAt.trim() ? body.runAt.trim() : null;
    const untilRaw = typeof body?.until === 'string' && body.until.trim() ? body.until.trim() : null;
    const timezone = typeof body?.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : 'UTC';
    if (!prompt || (!cron && !runAtRaw)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'prompt and either cron or runAt are required.' }));
      return true;
    }
    let until: string | null = null;
    if (untilRaw) {
      const parsedUntil = normalizeScheduleInstant(untilRaw);
      if (!parsedUntil) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'until must be a valid ISO timestamp.' }));
        return true;
      }
      until = parsedUntil;
    }
    let cronOrRunAt: string;
    let nextRunAt: string;
    try {
      if (cron) {
        cronOrRunAt = cron;
        nextRunAt = nextCronRun(cron, new Date().toISOString(), timezone);
      } else {
        const parsedRunAt = normalizeScheduleInstant(runAtRaw!);
        if (!parsedRunAt) throw new Error('runAt must be a valid ISO timestamp.');
        cronOrRunAt = parsedRunAt;
        nextRunAt = parsedRunAt;
      }
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid schedule expression.' }));
      return true;
    }
    const id = `sched-${randomUUID().slice(0, 8)}`;
    deps.ops.createCustomSchedule({
      id,
      projectId: typeof body?.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null,
      title,
      prompt,
      cronOrRunAt,
      nextRunAt,
      until,
      timezone,
    });
    deps.sse?.recordLog('info', 'scheduler', `新建定时任务: ${title} (${cronOrRunAt})`, null);
    deps.sse?.broadcast({ type: 'inbox_updated' });
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ schedule: { id, title, prompt, cronOrRunAt, nextRunAt, until, timezone, enabled: true, dispatchMode: 'auto', consecutiveFailures: 0 } }));
    return true;
  }

  const schedModeMatch = /^\/v1\/schedules\/([^/]+)\/mode$/.exec(url.pathname);
  if (req.method === 'PUT' && schedModeMatch?.[1] && deps.ops) {
    const scheduleId = decodeRouteParam(schedModeMatch[1], 'scheduleId');
    const body = (await deps.readJson(req)) as { dispatchMode?: unknown };
    const parsed = AutomationDispatchModeSchema.safeParse(body?.dispatchMode);
    if (!parsed.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'dispatchMode must be off or auto.' }));
      return true;
    }
    const ok = deps.ops.updateScheduleDispatchMode(scheduleId, parsed.data);
    if (ok) {
      deps.sse?.recordLog('info', 'scheduler', `定时任务 ${scheduleId} → ${parsed.data}`, null);
      deps.sse?.broadcast({ type: 'inbox_updated' });
    }
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { ok: true, dispatchMode: parsed.data } : { error: 'Schedule not found' }));
    return true;
  }

  const schedRunNowMatch = /^\/v1\/schedules\/([^/]+)\/run-now$/.exec(url.pathname);
  if (req.method === 'POST' && schedRunNowMatch?.[1] && deps.ops) {
    const scheduleId = decodeRouteParam(schedRunNowMatch[1], 'scheduleId');
    const ok = deps.ops.triggerScheduleNow(scheduleId, new Date().toISOString());
    if (!ok) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Schedule not found' }));
      return true;
    }
    deps.sse?.recordLog('info', 'scheduler', `立即触发定时任务 ${scheduleId}`, null);
    deps.sse?.broadcast({ type: 'inbox_updated' });
    deps.onScheduleWake?.();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, schedule: deps.ops.getScheduleById(scheduleId) }));
    return true;
  }

  const schedItemMatch = /^\/v1\/schedules\/([^/]+)$/.exec(url.pathname);
  if (schedItemMatch?.[1] && deps.ops) {
    const scheduleId = decodeRouteParam(schedItemMatch[1], 'scheduleId');
    if (req.method === 'DELETE') {
      const ok = deps.ops.deleteSchedule(scheduleId);
      if (ok) {
        deps.sse?.recordLog('info', 'scheduler', `删除定时任务 ${scheduleId}`, null);
        deps.sse?.broadcast({ type: 'inbox_updated' });
      }
      res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? { ok: true } : { error: 'Schedule not found' }));
      return true;
    }
    if (req.method === 'PATCH') {
      const existing = deps.ops.getScheduleById(scheduleId);
      if (!existing) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Schedule not found' }));
        return true;
      }
      const body = (await deps.readJson(req)) as {
        title?: unknown;
        prompt?: unknown;
        cron?: unknown;
        runAt?: unknown;
        until?: unknown;
        timezone?: unknown;
        enabled?: unknown;
      };
      const prompt = typeof body?.prompt === 'string' && body.prompt.trim() ? body.prompt.trim() : existing.prompt;
      const title = typeof body?.title === 'string' && body.title.trim()
        ? body.title.trim()
        : typeof body?.prompt === 'string' && body.prompt.trim() ? body.prompt.trim().slice(0, 60) : existing.title;
      const timezone = typeof body?.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : existing.timezone;
      let until: string | null | undefined = undefined;
      if (body?.until === null || body?.until === '') {
        until = null;
      } else if (typeof body?.until === 'string' && body.until.trim()) {
        const parsedUntil = normalizeScheduleInstant(body.until.trim());
        if (!parsedUntil) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'until must be a valid ISO timestamp.' }));
          return true;
        }
        until = parsedUntil;
      }
      const cron = typeof body?.cron === 'string' && body.cron.trim() ? body.cron.trim() : null;
      const runAtRaw = typeof body?.runAt === 'string' && body.runAt.trim() ? body.runAt.trim() : null;
      let cronOrRunAt: string | undefined;
      let nextRunAt: string | undefined;
      try {
        if (cron) {
          cronOrRunAt = cron;
          nextRunAt = nextCronRun(cron, new Date().toISOString(), timezone);
        } else if (runAtRaw) {
          const parsedRunAt = normalizeScheduleInstant(runAtRaw);
          if (!parsedRunAt) throw new Error('runAt must be a valid ISO timestamp.');
          cronOrRunAt = parsedRunAt;
          nextRunAt = parsedRunAt;
        }
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid schedule expression.' }));
        return true;
      }
      const enabled = typeof body?.enabled === 'boolean' ? body.enabled : (cron || runAtRaw ? true : undefined);
      const updated = deps.ops.updateSchedule(scheduleId, {
        title,
        prompt,
        cronOrRunAt,
        nextRunAt,
        until,
        timezone,
        enabled,
        ...(enabled === true ? { dispatchMode: 'auto' as const } : {}),
      });
      deps.sse?.recordLog('info', 'scheduler', `更新定时任务: ${title}`, null);
      deps.sse?.broadcast({ type: 'inbox_updated' });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ schedule: updated }));
      return true;
    }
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
    deps.sse?.broadcast({ type: 'inbox_updated' });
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

  return false;
}
