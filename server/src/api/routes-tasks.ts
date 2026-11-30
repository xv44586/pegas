import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { MemoryCategorySchema } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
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
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        task,
        runs,
        events: deps.tasks.listTimelineEvents(100, task.id),
        artifacts: deps.tasks.listArtifactsByTask(task.id),
        audit: deps.tasks.listAuditByTask(task.id, 100),
        contextSnapshot,
      }),
    );
    return true;
  }

  // POST /v1/tasks/:id/:action (steer | cancel | reopen | merge)
  const taskAction = /^\/v1\/tasks\/([^/]+)\/(steer|cancel|reopen|merge)$/.exec(path);
  if (method === 'POST' && taskAction?.[1] && taskAction[2]) {
    const taskId = taskAction[1];
    const action = taskAction[2];
    const task = deps.tasks.getTask(taskId);
    if (!task) throw new HttpError(404, 'not_found', 'Task not found.');

    if (action === 'steer') {
      const body = (await readJson(req)) as { instruction?: string };
      const instruction = (body.instruction ?? '').trim();
      if (!instruction) throw new HttpError(400, 'validation_error', 'instruction is required.');
      const steered = (await deps.runManager?.steer(taskId, instruction)) ?? false;
      const evId = `ev-${randomUUID().slice(0, 8)}`;
      deps.tasks.insertTimelineEvent({
        id: evId,
        taskId,
        runId: task.activeRunId,
        sourceChannel: 'web',
        externalMessageId: null,
        kind: 'user_message',
        content: `[插话] ${instruction}`,
        steerConsumedByRunId: steered ? task.activeRunId : null,
        metadata: { steered },
        createdAt: new Date().toISOString(),
      });
      deps.sse.broadcast({ type: 'timeline_updated', eventId: evId, taskId });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, steered }));
      return true;
    }

    if (action === 'cancel') {
      await deps.runManager?.cancel(taskId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'cancelled' }));
      return true;
    }

    if (action === 'reopen') {
      const body = (await readJson(req)) as { instruction?: string; executorId?: string };
      const newRunId = `run-${randomUUID().slice(0, 8)}`;
      deps.tasks.incrementReopened(taskId, newRunId, body.executorId);
      const updated = deps.tasks.getTask(taskId)!;
      deps.sse.broadcast({ type: 'task_updated', taskId, status: 'running' });
      if (deps.runManager) void deps.runManager.startRun(updated, newRunId, body.instruction);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, task: updated, runId: newRunId }));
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
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ approvals: deps.ops.listPendingApprovals() }));
    return true;
  }

  const apprResolve = /^\/v1\/approvals\/([^/]+)\/resolve$/.exec(path);
  if (method === 'POST' && apprResolve?.[1] && deps.ops) {
    const body = (await readJson(req)) as { decision?: 'approved' | 'rejected'; note?: string };
    if (body.decision !== 'approved' && body.decision !== 'rejected') {
      throw new HttpError(400, 'validation_error', 'decision must be approved or rejected.');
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
          deps.tasks.incrementReopened(task.id, resumedRunId);
          const refreshed = deps.tasks.getTask(task.id)!;
          const resumeNote = `审批已通过 (${resolved.summary})${body.note ? `，备注：${body.note}` : ''}。请基于 progress.md 断点继续完成任务。`;
          void deps.runManager.startRun(refreshed, resumedRunId, resumeNote);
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

  // Memories: GET /v1/memories, POST /v1/memories, DELETE /v1/memories/:id (with pinned.md atomic render!)
  if (method === 'GET' && path === '/v1/memories' && deps.memories) {
    const projectId = url.searchParams.get('projectId');
    const scope = projectId ? 'project' : 'user';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items: deps.memories.listPinned(scope, projectId) }));
    return true;
  }

  if (method === 'POST' && path === '/v1/memories' && deps.memories) {
    const body = (await readJson(req)) as { scope?: 'user' | 'project'; projectId?: string | null; category?: string; content?: string };
    const content = (body.content ?? '').trim();
    if (!content) throw new HttpError(400, 'validation_error', 'content is required.');
    const now = new Date().toISOString();
    const scope = body.scope === 'project' ? ('project' as const) : ('user' as const);
    const projectId = scope === 'project' ? (body.projectId ?? null) : null;
    const item = {
      id: `mem-${randomUUID().slice(0, 8)}`,
      scope,
      projectId,
      tier: 'pinned' as const,
      category: MemoryCategorySchema.safeParse(body.category).success ? MemoryCategorySchema.parse(body.category) : 'preference',
      content,
      sourceType: 'user_explicit' as const,
      contentHash: '',
      keywords: content.slice(0, 60),
      sourceEventIds: [],
      deletedAt: null,
      sourceTaskId: null,
      supersededBy: null,
      lastRecalledAt: null,
      status: 'active' as const,
      createdAt: now,
      updatedAt: now,
    };
    deps.memories.insert(item);
    deps.memoryService?.renderPinnedFile(scope, projectId);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ item }));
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
