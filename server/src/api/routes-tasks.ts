import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { MemoryCategorySchema, MemoryStatusSchema, parseMemoryUntil } from '@pegas/contracts';
import { computeApprovalDigest, getApprovalLock, verifyApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { readParsedDiffArtifact } from '../executor/git-diff-collector.js';
import { parseApprovalGrantPayload } from '../executor/run-manager-helpers.js';
import { handleProjectArtifactRoute } from './routes-project-artifacts.js';
import { resolveBudgetContinuation } from './resolve-budget-continuation.js';
import type { ServerDeps } from './server.js';

export async function handleExtendedRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ServerDeps,
  readJson: (req: IncomingMessage) => Promise<unknown>,
): Promise<boolean> {
  const path = url.pathname;
  const method = req.method ?? 'GET';

  // GET /v1/report (Live progress modal)
  if (method === 'GET' && path === '/v1/report') {
    const activeTasks = deps.tasks.listActiveTasks();
    const recentTasks = deps.tasks.listTasks(10);
    const pendingApprovals = deps.ops?.listPendingApprovals() ?? [];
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

  // GET /v1/tasks/:id (full drawer detail including frozen Context Snapshot)
  const taskDetail = /^\/v1\/tasks\/([^/]+)$/.exec(path);
  if (method === 'GET' && taskDetail?.[1]) {
    const task = deps.tasks.getTask(taskDetail[1]);
    if (!task) throw new HttpError(404, 'not_found', 'Task not found.');
    const runs = deps.tasks.listRunsByTask(task.id);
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
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        task,
        runs,
        events: deps.tasks.listTimelineEvents(100, task.id),
        artifacts,
        audit: deps.tasks.listAuditByTask(task.id, 100),
        contextSnapshot,
      }),
    );
    return true;
  }

  if (await handleProjectArtifactRoute(req, res, url, deps.tasks, readJson)) return true;

  // POST /v1/tasks/:id/followups/:eventId (cancel | supersede_now | switch_to_append)
  const followUpAction = /^\/v1\/tasks\/([^/]+)\/followups\/([^/]+)$/.exec(path);
  if (method === 'POST' && followUpAction?.[1] && followUpAction[2]) {
    const taskId = followUpAction[1];
    const eventId = followUpAction[2];
    const task = deps.tasks.getTask(taskId);
    if (!task) throw new HttpError(404, 'not_found', 'Task not found.');
    const ev = deps.tasks.getTimelineEventById(eventId);
    if (!ev || ev.taskId !== taskId) throw new HttpError(404, 'not_found', 'Follow-up event not found.');
    const body = (await readJson(req)) as { action?: 'cancel' | 'supersede_now' | 'switch_to_append' };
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
      if (!deps.runManager) throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
      const meta = ev.metadata as { followUpInstruction?: string };
      const instr = (typeof meta.followUpInstruction === 'string' && meta.followUpInstruction.trim())
        ? meta.followUpInstruction.trim()
        : ev.content;
      const rerun = await deps.runManager.supersedeAndRerun(taskId, instr, [eventId]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, runId: rerun?.runId ?? null, task: rerun?.task ?? task }));
      return true;
    }
    throw new HttpError(400, 'validation_error', 'action must be cancel, supersede_now, or switch_to_append.');
  }

  // POST /v1/tasks/:id/:action (steer | cancel | reopen | merge)
  const taskAction = /^\/v1\/tasks\/([^/]+)\/(steer|cancel|reopen|merge)$/.exec(path);
  if (method === 'POST' && taskAction?.[1] && taskAction[2]) {
    const taskId = taskAction[1];
    const action = taskAction[2];
    const task = deps.tasks.getTask(taskId);
    if (!task) throw new HttpError(404, 'not_found', 'Task not found.');
    if (task.status === 'waiting_continue' && action !== 'cancel') {
      throw new HttpError(409, 'budget_decision_required', '请先处理待继续卡片上的预算决策。');
    }

    if (action === 'steer') {
      const body = (await readJson(req)) as { instruction?: string; mode?: 'append' | 'steer' | 'supersede' };
      const instruction = (body.instruction ?? '').trim();
      if (!instruction) throw new HttpError(400, 'validation_error', 'instruction is required.');
      const mode = body.mode ?? 'steer';
      const evId = `ev-${randomUUID().slice(0, 8)}`;

      if (mode === 'supersede' && deps.runManager) {
        deps.tasks.insertTimelineEvent({
          id: evId, taskId, runId: null, sourceChannel: 'web', externalMessageId: null,
          kind: 'user_message', content: instruction, steerConsumedByRunId: null,
          metadata: { routedTo: 'continue_task', followUpMode: 'supersede', followUpStatus: 'queued', followUpInstruction: instruction },
          createdAt: new Date().toISOString(),
        });
        const rerun = await deps.runManager.supersedeAndRerun(taskId, instruction, [evId]);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode: 'supersede', runId: rerun?.runId ?? null, eventId: evId }));
        return true;
      }

      if (mode === 'append') {
        deps.tasks.insertTimelineEvent({
          id: evId, taskId, runId: null, sourceChannel: 'web', externalMessageId: null,
          kind: 'user_message', content: instruction, steerConsumedByRunId: null,
          metadata: {
            routedTo: 'continue_task', followUpMode: 'append', followUpStatus: 'queued',
            followUpInstruction: instruction, queuedForAfterRunId: task.activeRunId,
          },
          createdAt: new Date().toISOString(),
        });
        deps.sse.broadcast({ type: 'timeline_updated', eventId: evId, taskId });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode: 'append', queued: true, eventId: evId }));
        return true;
      }

      const steered = (await deps.runManager?.steer(taskId, instruction)) ?? false;
      deps.tasks.insertTimelineEvent({
        id: evId,
        taskId,
        runId: task.activeRunId,
        sourceChannel: 'web',
        externalMessageId: null,
        kind: 'user_message',
        content: instruction,
        steerConsumedByRunId: null,
        metadata: {
          routedTo: 'continue_task', steered, followUpMode: 'steer', followUpStatus: 'steered',
          followUpInstruction: instruction, queuedForAfterRunId: task.activeRunId,
        },
        createdAt: new Date().toISOString(),
      });
      deps.sse.broadcast({ type: 'timeline_updated', eventId: evId, taskId });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: 'steer', steered, eventId: evId }));
      return true;
    }

    if (action === 'cancel') {
      if (!deps.runManager && task.status !== 'cancelled') throw new HttpError(503, 'worker_unavailable', 'Worker 管理器暂不可用。');
      if (task.status === 'waiting_continue' && deps.ops) deps.ops.expireBudgetContinuation(taskId);
      await deps.runManager?.cancel(taskId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'cancelled' }));
      return true;
    }

    if (action === 'reopen') {
      if (task.status === 'waiting_approval') {
        throw new HttpError(409, 'approval_decision_required', '请先处理该任务的审批卡，再继续运行。');
      }
      if (task.status === 'waiting_continue') {
        throw new HttpError(409, 'budget_decision_required', '请先处理该任务的预算暂停决策卡，再继续运行。');
      }
      const body = (await readJson(req)) as {
        instruction?: string;
        executorId?: string;
        expectedFailedRunId?: string;
        mode?: 'retry_sibling' | 'rework_child';
        baseRunId?: string;
      };
      if (body.expectedFailedRunId !== undefined) {
        const current = deps.tasks.getTask(taskId);
        if (!body.expectedFailedRunId || current?.status !== 'failed' || current.activeRunId !== body.expectedFailedRunId) {
          throw new HttpError(409, 'run_changed', '任务状态已更新，请刷新后查看最新运行。');
        }
      }
      const priorRuns = deps.tasks.listRunsByTask(taskId);
      const baseRun = (body.baseRunId ? priorRuns.find((r) => r.id === body.baseRunId) : null)
        ?? priorRuns.find((r) => r.id === task.activeRunId)
        ?? priorRuns[0]
        ?? null;
      const triggerKind = body.mode ?? (body.instruction?.trim() ? 'rework_child' : 'retry_sibling');
      const parentRunId = triggerKind === 'rework_child' ? (baseRun?.id ?? null) : (baseRun?.parentRunId ?? null);
      if (task.status === 'running' && deps.runManager) {
        await deps.runManager.cancel(taskId, 'superseded');
      }
      const newRunId = `run-${randomUUID().slice(0, 8)}`;
      deps.tasks.incrementReopened(taskId, newRunId, body.executorId);
      const updated = deps.tasks.getTask(taskId)!;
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
      deps.tasks.markTaskMerged(taskId);
      deps.sse.broadcast({ type: 'task_updated', taskId, status: task.status });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, merged: true }));
      return true;
    }
  }

  // Approvals: GET /v1/approvals & POST /v1/approvals/:id/resolve
  if (method === 'GET' && path === '/v1/approvals' && deps.ops) {
    const approvals = deps.ops.listPendingApprovals().map((a) => ({
      ...a,
      payloadDigest: getApprovalLock(deps.ops!, a.id)?.sha256 ?? computeApprovalDigest(a),
    }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ approvals }));
    return true;
  }

  const apprResolve = /^\/v1\/approvals\/([^/]+)\/resolve$/.exec(path);
  const budgetResolve = /^\/v1\/approvals\/([^/]+)\/budget$/.exec(path);
  if (method === 'POST' && budgetResolve?.[1]) {
    const result = resolveBudgetContinuation(deps, budgetResolve[1], await readJson(req));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
    return true;
  }
  if (method === 'POST' && apprResolve?.[1] && deps.ops) {
    const body = (await readJson(req)) as {
      decision?: 'approved' | 'rejected';
      note?: string;
      expectedPayloadSha256?: string;
      expectedPayloadDigest?: string;
    };
    if (body.decision !== 'approved' && body.decision !== 'rejected') {
      throw new HttpError(400, 'validation_error', 'decision must be approved or rejected.');
    }
    if (apprResolve[1].startsWith('budget:') && deps.ops.getPendingApprovalKind(apprResolve[1]) === 'budget_override') {
      throw new HttpError(409, 'budget_decision_required', '请使用待继续卡片选择如何处理预算。');
    }
    const pendingBefore = deps.ops.listPendingApprovals().find((a) => a.id === apprResolve[1]);
    let verifiedDigest: string | null = null;
    if (pendingBefore && body.decision === 'approved') {
      const lockCheck = verifyApprovalLock(deps.ops, pendingBefore, {
        expectedDigest: body.expectedPayloadDigest ?? body.expectedPayloadSha256 ?? null,
      });
      if (!lockCheck.ok) {
        throw new HttpError(409, 'approval_payload_drift', lockCheck.reason ?? 'Approval payload SHA-256 mismatch.');
      }
      verifiedDigest = lockCheck.actualDigest;
    }
    const resolved = deps.ops.resolveApproval(apprResolve[1], body.decision, body.note ?? null);
    if (!resolved) throw new HttpError(404, 'not_found', 'Approval not found.');
    deps.deskRepo?.resolveApprovalSnapshot(resolved.runId, body.decision, body.note ?? null);
    const inboxEv = deps.alwaysOn?.enqueueInbox({
      sourceChannel: 'web',
      eventType: 'approval_reply',
      batchKey: `task:${resolved.taskId}`,
      dedupeKey: `approval:${resolved.id}:${body.decision}`,
      taskId: resolved.taskId,
      payload: { kind: 'approval_reply', approvalId: resolved.id, decision: body.decision, note: body.note ?? null },
    });
    if (inboxEv) deps.alwaysOn?.ackInboxBatch([inboxEv.id]);
    const deliveredLive = (await deps.runManager?.resolveApproval(resolved.taskId, resolved.id, body.decision, body.note)) ?? false;
    let resumedRunId: string | null = null;
    if (body.decision === 'approved') {
      deps.tasks.updateTaskStatus(resolved.taskId, 'running');
      deps.sse.broadcast({ type: 'task_updated', taskId: resolved.taskId, status: 'running' });
      // If the previous Run parked and released its slot, spawn a fresh Run resuming from progress.md
      if (!deliveredLive && deps.runManager) {
        const task = deps.tasks.getTask(resolved.taskId);
        if (task) {
          resumedRunId = `run-${randomUUID().slice(0, 8)}`;
          const { grantedDirs } = parseApprovalGrantPayload(resolved.payloadPreview);
          const prevSessionRef = deps.tasks.listRunsByTask(task.id).find((r) => Boolean(r.executorSessionRef))?.executorSessionRef ?? null;
          deps.tasks.incrementReopened(task.id, resumedRunId);
          const refreshed = deps.tasks.getTask(task.id)!;
          const dirNote = grantedDirs.length > 0 ? `（已额外授权可写目录：${grantedDirs.join(', ')}）` : '';
          const lockNote = verifiedDigest ? ` [lock:${verifiedDigest.slice(0, 12)}]` : '';
          const resumeNote =
            resolved.actionKind === 'human_intervention'
              ? `人工介入已回复${body.note ? `：${body.note}` : '（已处理阻塞条件，请继续执行）'}。请基于上轮阻塞上下文与 progress.md 断点继续完成任务。`
              : `审批已通过 (${resolved.summary})${lockNote}${dirNote}${body.note ? `，备注：${body.note}` : ''}。请严格按已批准参数与 progress.md 断点继续完成任务，不得擅自更改参数。`;
          void deps.runManager.startRun(refreshed, resumedRunId, resumeNote, undefined, 'human', {
            grantedDirs: grantedDirs.length > 0 ? grantedDirs : undefined,
            resumeSessionRef: prevSessionRef,
            parentRunId: resolved.runId,
            triggerKind: 'resume_child',
            triggerInstruction: body.note?.trim() || resolved.summary,
          });
        }
      }
    } else if (!deliveredLive) {
      deps.tasks.updateTaskStatus(resolved.taskId, 'cancelled');
      deps.sse.broadcast({ type: 'task_updated', taskId: resolved.taskId, status: 'cancelled' });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ approval: resolved, resumedRunId }));
    return true;
  }

  // Memories: GET /v1/memories, POST /v1/memories, POST /v1/memories/:id/confirm, DELETE /v1/memories/:id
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
    const item = {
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
    deps.memories.insert(item);
    if (status === 'active') {
      deps.memoryService?.renderPinnedFile(scope, projectId);
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ item }));
    return true;
  }

  const memConfirm = /^\/v1\/memories\/([^/]+)\/confirm$/.exec(path);
  if (method === 'POST' && memConfirm?.[1] && deps.memories) {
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
          const out = deps.memoryService.confirmCandidate(
            memConfirm[1],
            overrideProvided ? { expiresAt } : undefined,
          );
          if (!out.ok) throw new HttpError(404, 'not_found', out.error);
          return out.item;
        })()
      : (() => {
          const item = deps.memories.confirmCandidate(
            memConfirm[1],
            overrideProvided ? { expiresAt } : undefined,
          );
          if (!item) throw new HttpError(404, 'not_found', 'Candidate memory not found.');
          return item;
        })();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ item: confirmed }));
    return true;
  }

  const memDel = /^\/v1\/memories\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && memDel?.[1] && deps.memories) {
    const projectId = url.searchParams.get('projectId');
    const scope = projectId ? 'project' : 'user';
    if (deps.memoryService) {
      deps.memoryService.deleteMemoryAndRefresh(memDel[1], scope, projectId);
    } else {
      deps.memories.deleteHard(memDel[1]);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, deletedId: memDel[1] }));
    return true;
  }

  // DELETE /v1/projects/:id (archive)
  const projDel = /^\/v1\/projects\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && projDel?.[1]) {
    deps.projects.archive(projDel[1]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, archivedId: projDel[1] }));
    return true;
  }

  return false;
}
