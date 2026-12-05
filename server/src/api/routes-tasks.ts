import { decodeRouteParam } from './http-utils.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { MemoryCategorySchema, MemoryStatusSchema, parseMemoryUntil, type Task } from '@pegas/contracts';
import { listCurrentApprovalRequests } from '../domain/approval-lock.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import { assertTaskTransitionAllowed, TERMINAL_TASK_STATUSES } from '../domain/task-transition.js';
import { currentWorkerQuestion } from '../executor/worker-clarification.js';
import { HttpError } from '../domain/errors.js';
import { bindRunWorkspacePolicy, runWorkspacePolicy } from '../domain/workspace-policy.js';
import { readParsedDiffArtifact } from '../executor/git-diff-collector.js';
import { assertTaskUnaccepted } from '../storage/repositories/task-delivery-acceptance.js';
import { handleApprovalRoutes } from './routes-approvals.js';
import { canRetryStoredRun, dispatchRoutedSteer, handleStoredRunRetry, v3ReopenTrigger, type TaskReopenInput } from './routes-message-followups.js';
import { handleProjectArtifactRoute } from './routes-project-artifacts.js';
import { readCuaAction } from '../mcp/cua-receipt.js';
import { externalWriteReviewKey, externalWriteReviewMessage, readExternalWriteReceipt, type ExternalWriteReview } from '../mcp/external-write-approval.js';
import { handleCuaReview } from './routes-cua-review.js';
import { queryTaskDelivery } from '../storage/repositories/task-timeline-queries.js';
import type { ServerDeps } from './server.js';
export { assertTaskTransitionAllowed } from '../domain/task-transition.js';

export async function handleExtendedRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>,
): Promise<boolean> {
  const path = url.pathname;
  const method = req.method ?? 'GET';

  if (method === 'GET' && path === '/v1/report') {
    const activeTasks = deps.tasks.listActiveTasks();
    const recentTasks = deps.tasks.listTasks(10);
    const pendingApprovals = deps.ops ? listCurrentApprovalRequests(deps.tasks, deps.ops) : [];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        activeCount: activeTasks.length,
        pendingApprovalCount: pendingApprovals.length,
        activeTasks,
        recentTasks,
        pendingApprovals,
      }),
    );
    return true;
  }

  const taskDetail = /^\/v1\/tasks\/([^/]+)$/.exec(path);
  if (method === 'GET' && taskDetail?.[1]) {
    const taskId = decodeRouteParam(taskDetail[1], 'taskId');
    const task = deps.tasks.getTask(taskId);
    if (!task) throw new HttpError(404, 'not_found', 'Task not found.');
    const runs = deps.tasks.listRunsByTask(task.id);
    const retryRunId = task.status === 'failed' && task.activeRunId && canRetryStoredRun(deps, task.activeRunId) ? task.activeRunId : null;
    const cuaAction = deps.config.piRpcBinary && deps.ops ? readCuaAction(deps.ops, task.id) : null;
    const writeReceipt = (runId: string) => deps.config.piRpcBinary ? readExternalWriteReceipt(deps.ops, runId) : undefined;
    let contextSnapshot: unknown = null;
    const latestSnapPath = runs.find((r) => r.contextSnapshotPath)?.contextSnapshotPath;
    if (latestSnapPath && existsSync(latestSnapPath)) {
      try {
        contextSnapshot = JSON.parse(readFileSync(latestSnapPath, 'utf-8'));
      } catch {
        contextSnapshot = null;
      }
    }
    const artifacts = deps.tasks.listArtifactsByTask(task.id).map((artifact) => {
      if (artifact.kind !== 'diff') return artifact;
      const diff = readParsedDiffArtifact(artifact.filePath, deps.config.artifactsDir);
      return diff ? { ...artifact, diff } : artifact;
    });
    const eventPage = deps.tasks.listTaskEventsPage(task.id, 100);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        task,
        acceptanceRunId: deps.config.piRpcBinary ? deps.tasks.getSuccessfulDeliveryRunId(task) : undefined,
        currentDelivery: deps.config.piRpcBinary ? queryTaskDelivery(deps.tx, task, 'current') : undefined,
        previousDelivery: deps.config.piRpcBinary ? queryTaskDelivery(deps.tx, task, 'previous') : undefined,
        retryRunId,
        cuaReview: cuaAction ? { runId: cuaAction.runId, reviewed: cuaAction.state === 'reviewed' } : undefined,
        externalWriteReview: deps.config.piRpcBinary ? deps.ops?.getKv<ExternalWriteReview>(externalWriteReviewKey(task.id)) ?? undefined : undefined,
        externalWriteReceipt: task.activeRunId ? writeReceipt(task.activeRunId) : undefined,
        approvalHistory: deps.ops?.listResolvedApprovalsForTask(task.id) ?? [],
        runs,
        events: eventPage.events,
        pendingWorkerQuestion: currentWorkerQuestion(deps.tasks, task),
        hasMoreEvents: eventPage.hasMore,
        oldestEventAt: eventPage.oldestAt,
        oldestEventId: eventPage.oldestId,
        artifacts,
        audit: deps.tasks.listAuditByTask(task.id, 100).map(row => row.entryType === 'mcp_write_applied' && row.runId !== task.activeRunId
          ? { ...row, externalWriteReceipt: writeReceipt(row.runId) } : row),
        contextSnapshot,
      }),
    );
    return true;
  }

  const taskEventsRoute = /^\/v1\/tasks\/([^/]+)\/events$/.exec(path);
  if (method === 'GET' && taskEventsRoute?.[1]) {
    const taskId = decodeRouteParam(taskEventsRoute[1], 'taskId');
    const task = deps.tasks.getTask(taskId);
    if (!task) throw new HttpError(404, 'not_found', 'Task not found.');
    const limitParam = Number(url.searchParams.get('limit') ?? 100);
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(Math.floor(limitParam), 200) : 100;
    const before = url.searchParams.get('before') ?? undefined;
    const beforeId = url.searchParams.get('beforeId') ?? undefined;
    const page = deps.tasks.listTaskEventsPage(task.id, limit, before, beforeId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(page));
    return true;
  }

  const taskArchiveRoute = /^\/v1\/tasks\/([^/]+)\/archive$/.exec(path);
  if (method === 'POST' && taskArchiveRoute?.[1]) {
    const taskId = decodeRouteParam(taskArchiveRoute[1], 'taskId');
    const body = (await readJson(req)) as { archived?: boolean; legacyMigration?: boolean };
    const updated = deps.tasks.setTaskUiArchived(taskId, Boolean(body.archived), body.archived === true && body.legacyMigration === true);
    if (!updated) throw new HttpError(404, 'not_found', 'Task not found.');
    deps.sse.broadcast({ type: 'task_updated', taskId: updated.id, status: updated.status });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, task: updated }));
    return true;
  }

  if (await handleProjectArtifactRoute(req, res, url, deps.tasks, readJson)) return true;

  const followUpAction = /^\/v1\/tasks\/([^/]+)\/followups\/([^/]+)$/.exec(path);
  if (method === 'POST' && followUpAction?.[1] && followUpAction[2]) {
    const taskId = decodeRouteParam(followUpAction[1], 'taskId');
    const eventId = decodeRouteParam(followUpAction[2], 'eventId');
    const task = deps.tasks.getTask(taskId);
    if (!task) throw new HttpError(404, 'not_found', 'Task not found.');
    const body = (await readJson(req)) as { action?: 'cancel' | 'supersede_now' | 'switch_to_append' };
    const ev = deps.tasks.getTimelineEventById(eventId);
    if (!ev || ev.taskId !== taskId) throw new HttpError(404, 'not_found', 'Follow-up event not found.');
    if (ev.kind !== 'user_message' || ev.steerConsumedByRunId || !['queued', 'steered'].includes(String(ev.metadata.followUpStatus))) {
      throw new HttpError(409, 'followup_already_handled', '该指令已处理，请查看当前事项。');
    }
    const current = deps.tasks.getTask(taskId);
    if (deps.config.piRpcBinary) assertTaskUnaccepted(current);
    const canDismiss = body.action === 'cancel' && current && TERMINAL_TASK_STATUSES.has(current.status);
    if (ev.metadata.v3SteerStatus && !canDismiss) throw new HttpError(409, 'steer_already_dispatched', '该插话已尝试送达。请查看当前轮进展。');
    if (body.action === 'cancel') {
      deps.tasks.updateTimelineEventMetadata(eventId, { followUpStatus: 'cancelled' });
      deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'cancelled' }));
      return true;
    }
    if (body.action === 'switch_to_append') {
      deps.tasks.updateTimelineEventMetadata(eventId, { followUpMode: 'append', followUpStatus: 'queued' });
      deps.sse.broadcast({ type: 'timeline_updated', eventId, taskId });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'queued' }));
      return true;
    }
    if (body.action === 'supersede_now') {
      assertTaskTransitionAllowed(task, 'supersede_now');
      if (!deps.runManager) throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
      const meta = ev.metadata as {
        followUpInstruction?: string;
        followUpStatus?: string;
        queuedForAfterRunId?: string | null;
        attachments?: Array<{ id: string; originalName: string; mimeType: string; sizeBytes: number; path: string }>;
      };
      if (meta.followUpStatus !== 'queued' || ev.steerConsumedByRunId) {
        throw new HttpError(409, 'followup_already_handled', '该排队指令已取消或已执行，请刷新后查看。');
      }
      const instr = (typeof meta.followUpInstruction === 'string' && meta.followUpInstruction.trim())
        ? meta.followUpInstruction.trim()
        : ev.content;
      const expectedRunId = (body as { expectedRunId?: string | null }).expectedRunId ?? meta.queuedForAfterRunId ?? undefined;
      const atts = Array.isArray(meta.attachments) && meta.attachments.length > 0 ? meta.attachments : undefined;
      const rerun = await deps.runManager.supersedeAndRerun(taskId, instr, [eventId], expectedRunId, atts);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, runId: rerun?.runId ?? null, task: rerun?.task ?? task }));
      return true;
    }
    throw new HttpError(400, 'validation_error', 'action must be cancel, supersede_now, or switch_to_append.');
  }

  if (await handleCuaReview(req, res, path, deps, readJson)) return true;

  const taskAction = /^\/v1\/tasks\/([^/]+)\/(steer|cancel|reopen|merge)$/.exec(path);
  if (method === 'POST' && taskAction?.[1] && taskAction[2]) {
    const taskId = decodeRouteParam(taskAction[1], 'taskId');
    const action = taskAction[2] as 'steer' | 'cancel' | 'reopen' | 'merge';
    const task = deps.tasks.getTask(taskId);
    if (!task) throw new HttpError(404, 'not_found', 'Task not found.');
    if (action !== 'cancel') {
      assertTaskTransitionAllowed(task, action);
    }

    if (action === 'steer') {
      const body = (await readJson(req)) as { instruction?: string; mode?: 'append' | 'steer' | 'supersede'; expectedRunId?: string | null };
      const instruction = (body.instruction ?? '').trim();
      if (!instruction) throw new HttpError(400, 'validation_error', 'instruction is required.');
      const mode = body.mode ?? 'steer';
      const candidate = Boolean(deps.config.piRpcBinary);
      const writeAhead = candidate || mode !== 'steer';
      const evId = `ev-${randomUUID().slice(0, 8)}`;

      // Validate latest task snapshot & activeRunId AFTER await readJson(req) inside atomic tx
      const checkedTask = (deps.tx ? deps.tx.run.bind(deps.tx) : <T,>(fn: () => T) => fn())(() => {
        const latest = deps.tasks.getTask(taskId);
        if (!latest) throw new HttpError(404, 'not_found', 'Task not found.');
        assertTaskTransitionAllowed(latest, 'steer');
        if (deps.config.piRpcBinary) assertTaskUnaccepted(latest);
        if (latest.status !== 'running' && latest.status !== 'queued') {
          throw new HttpError(409, 'task_not_running', '任务已不在运行中，请刷新后直接发送新消息。');
        }
        if (body.expectedRunId !== undefined && latest.activeRunId !== body.expectedRunId) {
          throw new HttpError(409, 'run_changed', '任务运行轮次已变化，请刷新后重试。');
        }
        if (writeAhead) {
          deps.tasks.insertTimelineEvent({
            id: evId, taskId, runId: mode === 'steer' ? latest.activeRunId : null, sourceChannel: 'web', externalMessageId: null,
            kind: 'user_message', content: instruction, steerConsumedByRunId: null,
            metadata: {
              routedTo: 'continue_task', followUpMode: mode, followUpStatus: 'queued',
              ...(candidate && mode === 'steer' ? { v3SteerStatus: 'dispatching' } : {}),
              ...(candidate ? { workspacePolicy: deps.settings?.getStored().approvalPolicy ?? 'ask' } : {}),
              followUpInstruction: instruction, queuedForAfterRunId: latest.activeRunId,
            },
            createdAt: new Date().toISOString(),
          });
        }
        return latest;
      });

      if (mode === 'supersede' && deps.runManager) {
        const rerun = await deps.runManager.supersedeAndRerun(taskId, instruction, [evId]);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode: 'supersede', runId: rerun?.runId ?? null, eventId: evId }));
        return true;
      }

      if (mode === 'append') {
        deps.sse.broadcast({ type: 'timeline_updated', eventId: evId, taskId });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode: 'append', queued: true, eventId: evId }));
        return true;
      }

      const steered = candidate
        ? await dispatchRoutedSteer(deps, checkedTask, instruction, evId)
        : (await deps.runManager?.steer(taskId, instruction)) ?? false;
      if (!writeAhead) {
        deps.tasks.insertTimelineEvent({
          id: evId, taskId, runId: checkedTask.activeRunId, sourceChannel: 'web', externalMessageId: null,
          kind: 'user_message', content: instruction, steerConsumedByRunId: null,
          metadata: {
            routedTo: 'continue_task', steered, followUpMode: 'steer', followUpStatus: 'steered',
            followUpInstruction: instruction, queuedForAfterRunId: checkedTask.activeRunId,
          },
          createdAt: new Date().toISOString(),
        });
      }
      deps.sse.broadcast({ type: 'timeline_updated', eventId: evId, taskId });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: 'steer', steered, ...(candidate ? { queued: !steered } : {}), eventId: evId }));
      return true;
    }

    if (action === 'cancel') {
      if (!deps.runManager && task.status !== 'cancelled') throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
      const { clarificationRunId } = (await readJson(req) ?? {}) as { clarificationRunId?: string };
      const scope = clarificationRunId === undefined ? undefined : { expectedRunId: clarificationRunId, requireClarification: true };
      if (!scope && task.status === 'waiting_continue') deps.ops?.expireBudgetContinuation(taskId);
      if (scope) await deps.runManager?.cancel(taskId, 'cancelled', scope);
      else await deps.runManager?.cancel(taskId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'cancelled' }));
      return true;
    }

    if (action === 'reopen') {
      if (deps.config.piRpcBinary && deps.ops?.getKv(externalWriteReviewKey(taskId))) throw new HttpError(409, 'external_write_unknown', externalWriteReviewMessage);
      const body = (await readJson(req)) as TaskReopenInput;
      const triggerKind = deps.config.piRpcBinary ? v3ReopenTrigger(body) : body.mode ?? (body.instruction?.trim() ? 'rework_child' : 'retry_sibling');
      const newRunId = `run-${randomUUID().slice(0, 8)}`;
      const isFailedRetry = body.expectedFailedRunId !== undefined;
      if (isFailedRetry && !body.expectedFailedRunId) {
        throw new HttpError(409, 'run_changed', '任务状态已更新，请刷新后查看最新运行。');
      }
      const expectedRunId = isFailedRetry
        ? body.expectedFailedRunId
        : (body.expectedRunId !== undefined ? body.expectedRunId : task.activeRunId);
      if (handleStoredRunRetry(deps, res, taskId, body)) return true;
      if (body.requireRoutedReplay) {
        throw new HttpError(409, 'retry_inputs_unavailable', '原指令无法直接复用。请在事项内补充指令后继续。');
      }
      const { prevTask, nextTask, parentRunId } = deps.tx.run(() => {
        const claim = deps.tasks.claimTaskReopen(taskId, newRunId, {
          executorId: body.executorId, expectedActiveRunId: expectedRunId, requireFailed: isFailedRetry,
          requireUnaccepted: Boolean(deps.config.piRpcBinary),
        });
        const priorRuns = deps.tasks.listRunsByTask(taskId);
        const baseRun = (body.baseRunId ? priorRuns.find((run) => run.id === body.baseRunId) : null)
          ?? priorRuns.find((run) => run.id === claim.prevTask.activeRunId) ?? priorRuns[0] ?? null;
        if (deps.config.piRpcBinary && deps.ops) bindRunWorkspacePolicy(deps.ops, newRunId,
          deps.settings?.getStored().approvalPolicy ?? 'ask',
          triggerKind === 'retry_sibling' ? runWorkspacePolicy(deps.ops, isFailedRetry ? expectedRunId : baseRun?.id) : null);
        return { ...claim, parentRunId: triggerKind === 'rework_child' ? baseRun?.id ?? null : baseRun?.parentRunId ?? null };
      });
      if ((prevTask.status === 'running' || prevTask.status === 'queued') && deps.runManager) {
        await deps.runManager.cancel(taskId, 'superseded', { expectedRunId: prevTask.activeRunId, skipTaskStatusUpdate: true });
        if (!deps.tasks.updateTaskStatusIfActiveRun(taskId, 'running', newRunId)) {
          throw new HttpError(409, 'run_changed', '任务状态已更新，请刷新后重试。');
        }
      }
      const updated = deps.tasks.getTask(taskId) ?? nextTask;
      deps.sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
      if (deps.runManager) {
        void deps.runManager.startRun(updated, newRunId, body.instruction, undefined, 'human', {
          parentRunId,
          triggerKind,
          triggerInstruction: body.instruction?.trim() || null,
        });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task: updated, runId: newRunId, parentRunId, triggerKind }));
      return true;
    }

    if (action === 'merge') {
      if (deps.config.piRpcBinary) {
        const body = (await readJson(req)) as { expectedRunId?: unknown } | null;
        if (typeof body?.expectedRunId !== 'string' || !body.expectedRunId.trim()) {
          throw new HttpError(400, 'delivery_run_required', '请先打开本轮交付再验收。');
        }
        const result = deps.tasks.acceptDelivery(taskId, body.expectedRunId);
        if (result.changed) deps.sse.broadcast({ type: 'task_updated', taskId, status: 'completed' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, merged: true, acceptedAt: result.acceptedAt, runId: body.expectedRunId }));
        return true;
      }
      deps.tasks.markTaskMerged(taskId);
      deps.sse.broadcast({ type: 'task_updated', taskId, status: task.status });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, merged: true }));
      return true;
    }
  }

  if (await handleApprovalRoutes(req, res, path, deps, readJson)) return true;

  if (method === 'GET' && path === '/v1/memories' && deps.memories) {
    const projectId = url.searchParams.get('projectId');
    const scope = projectId ? 'project' : 'user';
    const rawStatus = url.searchParams.get('status');
    let items;
    if (rawStatus !== null) {
      const parsedStatus = MemoryStatusSchema.safeParse(rawStatus);
      if (!parsedStatus.success) {
        throw new HttpError(400, 'validation_error', 'Invalid memory status filter.');
      }
      items = deps.memories.listByStatus(scope, projectId, parsedStatus.data);
    } else {
      items = deps.memories.listPinned(scope, projectId);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items }));
    return true;
  }

  if (method === 'POST' && path === '/v1/memories' && deps.memories) {
    const body = (await readJson(req)) as {
      scope?: 'user' | 'project';
      projectId?: string | null;
      category?: string;
      content?: string;
      until?: unknown;
      expiresAt?: unknown;
      status?: 'active' | 'candidate';
    };
    const content = (body.content ?? '').trim();
    if (!content) throw new HttpError(400, 'validation_error', 'content is required.');
    let expiresAt: string | null = null;
    const rawExpiry = body.until !== undefined ? body.until : body.expiresAt;
    if (rawExpiry !== undefined && rawExpiry !== null) {
      if (typeof rawExpiry !== 'string') {
        throw new HttpError(400, 'validation_error', 'until/expiresAt must be a YYYY-MM-DD date or ISO-8601 timestamp.');
      }
      const parsedUntil = parseMemoryUntil(rawExpiry);
      if (!parsedUntil.ok) {
        throw new HttpError(400, 'validation_error', parsedUntil.error);
      }
      expiresAt = parsedUntil.expiresAt;
    }
    const now = new Date().toISOString();
    const scope = body.scope === 'project' ? ('project' as const) : ('user' as const);
    const projectId = scope === 'project' ? (body.projectId ?? null) : null;
    const status = body.status === 'candidate' ? ('candidate' as const) : ('active' as const);
    const cat = MemoryCategorySchema.safeParse(body.category);
    const input = {
      id: `mem-${randomUUID().slice(0, 8)}`,
      scope,
      projectId,
      tier: 'pinned' as const,
      category: cat.success ? cat.data : ('preference' as const),
      content,
      sourceType: 'user_explicit' as const,
      contentHash: '',
      keywords: content.slice(0, 60),
      sourceEventIds: [],
      deletedAt: null,
      expiresAt,
      archivedAt: null,
      sourceTaskId: null,
      supersededBy: null,
      lastRecalledAt: null,
      status,
      createdAt: now,
      updatedAt: now,
    };
    let item;
    if (deps.memoryService) {
      const created = deps.memoryService.createMemory(input);
      if (!created.ok) throw new HttpError(400, 'validation_error', created.error);
      item = created.item;
    } else {
      const scan = new PrivacyMasker().scanCandidateMemory(`${content}\n${input.keywords}`);
      if (!scan.ok) {
        throw new HttpError(400, 'privacy_blocked', scan.reason ?? 'Blocked memory content containing raw secret or prompt injection.');
      }
      deps.memories.insert(input);
      item = input;
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ item }));
    return true;
  }

  const memConfirm = /^\/v1\/memories\/([^/]+)\/confirm$/.exec(path);
  if (method === 'POST' && memConfirm?.[1] && deps.memories) {
    const memId = decodeRouteParam(memConfirm[1], 'memoryId');
    const body = (await readJson(req)) as { until?: unknown; expiresAt?: unknown };
    let overrideProvided = false;
    let expiresAt: string | null = null;
    const rawExpiry = body.until !== undefined ? body.until : body.expiresAt;
    if (rawExpiry !== undefined) {
      overrideProvided = true;
      if (rawExpiry === null) {
        expiresAt = null;
      } else if (typeof rawExpiry !== 'string') {
        throw new HttpError(400, 'validation_error', 'until/expiresAt must be a YYYY-MM-DD date or ISO-8601 timestamp.');
      } else {
        const parsedUntil = parseMemoryUntil(rawExpiry);
        if (!parsedUntil.ok) {
          throw new HttpError(400, 'validation_error', parsedUntil.error);
        }
        expiresAt = parsedUntil.expiresAt;
      }
    }
    const confirmed = deps.memoryService
      ? (() => {
          const out = deps.memoryService.confirmCandidate(memId, overrideProvided ? { expiresAt } : undefined);
          if (!out.ok) throw new HttpError(404, 'not_found', out.error);
          return out.item;
        })()
      : (() => {
          const item = deps.memories.confirmCandidate(memId, overrideProvided ? { expiresAt } : undefined);
          if (!item) throw new HttpError(404, 'not_found', 'Candidate memory not found.');
          return item;
        })();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ item: confirmed }));
    return true;
  }

  const memDel = /^\/v1\/memories\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && memDel?.[1] && deps.memories) {
    const memId = decodeRouteParam(memDel[1], 'memoryId');
    if (deps.memoryService) {
      deps.memoryService.deleteMemoryAndRefresh(memId);
    } else {
      deps.memories.deleteHard(memId);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, deletedId: memId }));
    return true;
  }

  const projDel = /^\/v1\/projects\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && projDel?.[1]) {
    const projId = decodeRouteParam(projDel[1], 'projectId');
    deps.projects.archive(projId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, archivedId: projId }));
    return true;
  }

  return false;
}
