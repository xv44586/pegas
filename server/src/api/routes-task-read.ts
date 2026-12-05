import { existsSync, readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import type { Task } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import { readParsedDiffArtifact } from '../executor/git-diff-collector.js';
import { currentWorkerQuestion } from '../executor/worker-clarification.js';
import { readCuaAction, readCuaSetupRequired } from '../mcp/cua-receipt.js';
import { externalWriteReviewKey, readExternalWriteReceipt, type ExternalWriteReview } from '../mcp/external-write-approval.js';
import { queryTaskArtifacts, queryTaskDiffPath } from '../storage/repositories/task-artifact-reads.js';
import { queryTaskDelivery } from '../storage/repositories/task-timeline-queries.js';
import { decodeRouteParam } from './http-utils.js';
import { canRetryStoredRun } from './routes-message-followups.js';
import type { ServerDeps } from './server.js';

function taskArtifacts(deps: ServerDeps, taskId: string, view: 'focus' | 'changes' | 'full') {
  const artifacts = view === 'full' ? deps.tasks.listArtifactsByTask(taskId) : queryTaskArtifacts(deps.tx, taskId, true);
  return artifacts.map((artifact) => {
    if (artifact.kind !== 'diff') return artifact;
    if (view === 'focus') return { ...artifact, diffDeferred: true };
    const diff = readParsedDiffArtifact(artifact.filePath, deps.config.artifactsDir);
    if (!diff) return artifact;
    return { ...artifact, diff: view === 'changes' ? { ...diff, lines: [] } : diff };
  });
}

function sendPrivateJson(res: ServerResponse, payload: unknown) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

export function handleTaskReadRoutes(method: string, url: URL, res: ServerResponse, deps: ServerDeps): boolean {
  if (method !== 'GET') return false;
  const detail = /^\/v1\/tasks\/([^/]+)$/.exec(url.pathname);
  const changes = /^\/v1\/tasks\/([^/]+)\/changes$/.exec(url.pathname);
  const preview = /^\/v1\/tasks\/([^/]+)\/diffs\/([^/]+)$/.exec(url.pathname);
  const taskIdSegment = (detail ?? changes ?? preview)?.[1];
  if (!taskIdSegment) return false;

  const taskId = decodeRouteParam(taskIdSegment, 'taskId');
  const task = deps.tasks.getTask(taskId);
  if (!task) throw new HttpError(404, 'not_found', 'Task not found.');
  if (preview?.[2]) {
    const id = decodeRouteParam(preview[2], 'artifactId');
    const filePath = queryTaskDiffPath(deps.tx, taskId, id);
    const diff = filePath && readParsedDiffArtifact(filePath, deps.config.artifactsDir);
    if (!diff) throw new HttpError(404, 'not_found', 'Diff preview not found for this task.');
    sendPrivateJson(res, { id, diff });
  } else if (changes) {
    sendPrivateJson(res, { artifacts: taskArtifacts(deps, taskId, 'changes') });
  } else {
    readTaskDetail(res, deps, task, Boolean(deps.config.piRpcBinary) && url.searchParams.get('view') === 'focus');
  }
  return true;
}

function readTaskDetail(res: ServerResponse, deps: ServerDeps, task: Task, compact: boolean) {
  const runs = deps.tasks.listRunsByTask(task.id);
  const retryRunId = task.status === 'failed' && task.activeRunId && canRetryStoredRun(deps, task.activeRunId) ? task.activeRunId : null;
  const cuaAction = deps.config.piRpcBinary && deps.ops ? readCuaAction(deps.ops, task.id) : null;
  const writeReceipt = (runId: string) => deps.config.piRpcBinary ? readExternalWriteReceipt(deps.ops, runId) : undefined;
  let contextSnapshot: unknown = null;
  const latestSnapPath = !compact && runs.find((run) => run.contextSnapshotPath)?.contextSnapshotPath;
  if (latestSnapPath && existsSync(latestSnapPath)) {
    try {
      contextSnapshot = JSON.parse(readFileSync(latestSnapPath, 'utf-8'));
    } catch {
      contextSnapshot = null;
    }
  }
  const artifacts = taskArtifacts(deps, task.id, compact ? 'focus' : 'full');
  const eventPage = deps.tasks.listTaskEventsPage(task.id, 100);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    task,
    acceptanceRunId: deps.config.piRpcBinary ? deps.tasks.getSuccessfulDeliveryRunId(task) : undefined,
    currentDelivery: deps.config.piRpcBinary ? queryTaskDelivery(deps.tx, task, 'current') : undefined,
    previousDelivery: deps.config.piRpcBinary ? queryTaskDelivery(deps.tx, task, 'previous') : undefined,
    retryRunId,
    cuaReview: cuaAction ? { runId: cuaAction.runId, reviewed: cuaAction.state === 'reviewed' } : undefined,
    cuaSetup: deps.config.piRpcBinary && task.activeRunId && readCuaSetupRequired(deps.tasks, task.id, task.activeRunId)
      ? { runId: task.activeRunId } : undefined,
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
  }));
}
