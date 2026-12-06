import type { Run, Task, TimelineEvent } from '@pegas/contracts';
import type { TaskArtifactPayload, TaskDetailPayload } from '../../api/client.js';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { auditRowsToActivity, inferToolCategory, type ActivityEntry, type RawAuditRow } from './run-activity-grouping.js';

export interface TurnFollowUpMessage {
  id: string;
  content: string;
  mode: 'steer' | 'append';
  status: string;
  sourceChannel: TimelineEvent['sourceChannel'];
  createdAt: string;
}

export interface ThreadTurn {
  id: string;
  index: number;
  userText: string;
  sourceChannel: TimelineEvent['sourceChannel'];
  createdAt: string;
  runs: Run[];
  primaryRun: Run | null;
  status: 'running' | 'blocked' | 'done' | 'failed';
  dispatchMeta: string;
  activity: ActivityEntry[];
  artifacts: TaskArtifactPayload[];
  followUpMessages: TurnFollowUpMessage[];
  durationMs: number | null;
  summary: string | null;
  errorMessage: string | null;
  checkOutput?: string;
}

export interface CumulativeFileItem {
  workspace?: string;
  path: string;
  add: number;
  del: number;
  branch?: string;
  baseRef?: string;
  artifactTitle: string;
}

function extractLiveCallId(id: string, runId: string): string | null {
  let raw = id.trim();
  if (!raw || raw.startsWith('audit-tool:')) return null;
  if (raw.startsWith('live:')) raw = raw.slice(5);
  if (raw.startsWith(`${runId}:`)) raw = raw.slice(runId.length + 1);
  return raw || null;
}

function failedProjectCheckOutput(audit: TaskDetailPayload['audit'] | undefined, run: Run): string | undefined {
  if (run.status !== 'failed') return;
  const receipt = audit?.find((row) => row.runId === run.id && row.entryType === 'project_check');
  if (!receipt?.detailJson) return;
  try {
    const result = JSON.parse(receipt.detailJson) as { status?: unknown; outputPreview?: unknown } | null;
    if (result?.status === 'failed' && typeof result.outputPreview === 'string') return result.outputPreview.trim() || undefined;
  } catch {
    // The failure headline and Diff remain readable when older audit data is malformed.
  }
}

function collectAuditToolCallIds(detail: TaskDetailPayload | null, runId: string) {
  const callIds = new Set<string>();
  let unkeyedCount = 0;
  for (const row of (detail?.audit ?? []) as RawAuditRow[]) {
    if (row.runId !== runId || row.entryType !== 'tool_call') continue;
    let callId: string | null = null;
    if (row.detailJson) {
      try {
        const parsed = JSON.parse(row.detailJson) as { callId?: unknown };
        if (typeof parsed.callId === 'string' && parsed.callId.trim()) callId = parsed.callId.trim();
      } catch { /* ignore malformed detailJson */ }
    }
    if (callId) callIds.add(callId);
    else unkeyedCount += 1;
  }
  return { callIds, unkeyedCount };
}

function mergeLiveForRun(
  detail: TaskDetailPayload | null,
  run: Run,
  liveActivity: ActivityEntry[],
  liveTools: ToolCallItem[],
): ActivityEntry[] {
  const fromAudit = auditRowsToActivity(detail?.audit ?? [], run.id);
  if (run.status !== 'running') return fromAudit;

  const { callIds: auditCallIds, unkeyedCount } = collectAuditToolCallIds(detail, run.id);
  const matchingLiveAct = liveActivity.filter((a) => !a.runId || a.runId === run.id);
  if (matchingLiveAct.length > 0) {
    const existingIds = new Set(fromAudit.map((e) => e.id));
    const existingNotes = new Set(fromAudit.filter((e) => e.kind === 'note').map((e) => e.text.trim()));
    let skippedUnkeyed = 0;
    const extra = matchingLiveAct.filter((e) => {
      if (existingIds.has(e.id)) return false;
      if (e.kind === 'note') return !existingNotes.has(e.text.trim());
      if (e.kind === 'tool') {
        const cid = extractLiveCallId(e.id, run.id);
        if (auditCallIds.has(e.id) || (cid !== null && auditCallIds.has(cid))) return false;
        if (skippedUnkeyed < unkeyedCount) { skippedUnkeyed += 1; return false; }
      }
      return true;
    });
    return extra.length > 0 ? [...fromAudit, ...extra] : fromAudit;
  }

  const matchingTools = liveTools.filter((t) => !t.runId || t.runId === run.id);
  if (matchingTools.length === 0) return fromAudit;
  let skippedUnkeyed = 0;
  const extraTools: ActivityEntry[] = [];
  for (const t of matchingTools) {
    const cid = extractLiveCallId(t.id, run.id);
    if (auditCallIds.has(t.id) || (cid !== null && auditCallIds.has(cid))) continue;
    if (skippedUnkeyed < unkeyedCount) { skippedUnkeyed += 1; continue; }
    extraTools.push({
      kind: 'tool',
      id: `live:${t.id}`,
      runId: run.id,
      toolName: t.name,
      category: inferToolCategory(t.name),
      argsPreview: t.args,
      outputPreview: t.output || undefined,
      resultSummary: t.resultSummary,
      status: t.status === 'failed' ? 'error' : t.status === 'running' ? 'running' : 'done',
      exitCode: t.exitCode ?? null,
    });
  }
  return extraTools.length > 0 ? [...fromAudit, ...extraTools] : fromAudit;
}

function sortRunsForTurns(rawRuns: Run[]): Run[] {
  const byId = new Map(rawRuns.map((r) => [r.id, r]));
  const depthCache = new Map<string, number>();
  const getDepth = (run: Run, seen = new Set<string>()): number => {
    const cached = depthCache.get(run.id);
    if (cached !== undefined) return cached;
    if (!run.parentRunId || seen.has(run.id)) return 0;
    const parent = byId.get(run.parentRunId);
    if (!parent) return 0;
    seen.add(run.id);
    const depth = 1 + getDepth(parent, seen);
    depthCache.set(run.id, depth);
    return depth;
  };
  return [...rawRuns].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt)
    || (getDepth(a) - getDepth(b))
    || ((a.triggerKind === 'resume_child' ? 1 : 0) - (b.triggerKind === 'resume_child' ? 1 : 0))
    || a.id.localeCompare(b.id),
  );
}

function findTurnIdxByTimestamp(runGroups: Run[][], createdAt: string): number {
  for (let i = runGroups.length - 1; i >= 0; i -= 1) {
    if (createdAt >= runGroups[i]![0]!.createdAt) return i;
  }
  return 0;
}

function formatDispatchMeta(runs: Run[], workerProfile: string | null): string {
  const executors = Array.from(new Set(runs.map((r) => r.executorId).filter(Boolean)));
  const parts: string[] = [];
  if (executors.length > 0) parts.push(executors.join(' → '));
  if (workerProfile) parts.push(`profile: ${workerProfile}`);
  return parts.join(' · ');
}

function deriveTurnStatus(run: Run | null): ThreadTurn['status'] {
  if (!run) return 'done';
  if (run.status === 'running' || run.status === 'queued') return 'running';
  if (run.status === 'waiting_approval') return 'blocked';
  return run.status === 'failed' ? 'failed' : 'done';
}

function attributeArtifactsToTurns(runGroups: Run[][], artifacts: TaskArtifactPayload[]): TaskArtifactPayload[][] {
  const buckets: TaskArtifactPayload[][] = runGroups.map(() => []);
  if (runGroups.length === 0 || artifacts.length === 0) return buckets;
  const runToGroupIdx = new Map<string, number>();
  runGroups.forEach((group, idx) => { for (const r of group) runToGroupIdx.set(r.id, idx); });
  for (const art of [...artifacts].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const idx = art.runId && runToGroupIdx.has(art.runId)
      ? runToGroupIdx.get(art.runId)!
      : findTurnIdxByTimestamp(runGroups, art.createdAt);
    buckets[idx]!.push(art);
  }
  return buckets;
}

function toFollowUpMessage(ev: TimelineEvent): TurnFollowUpMessage {
  const meta = (ev.metadata ?? {}) as { followUpMode?: string; followUpStatus?: string; v3SteerStatus?: string; followUpNeedsReview?: boolean };
  const mode = meta.followUpMode === 'append' ? 'append' : 'steer';
  const status = ev.metadata.workerClarificationQuestionId ? 'clarified' : ev.metadata.approvalRedirectRunId ? 'redirected'
    : meta.followUpStatus === 'cancelled' && meta.v3SteerStatus === 'unknown' ? 'dismissed_unknown'
    : meta.followUpStatus !== 'cancelled' && typeof meta.v3SteerStatus === 'string' ? meta.v3SteerStatus
    : meta.followUpStatus === 'queued' && meta.followUpNeedsReview ? 'replaced_queue'
    : typeof meta.followUpStatus === 'string'
    ? meta.followUpStatus
    : ev.steerConsumedByRunId ? 'consumed' : mode === 'append' ? 'queued' : 'steered';
  return { id: ev.id, content: ev.content, mode, status, sourceChannel: ev.sourceChannel, createdAt: ev.createdAt };
}

export function buildTaskTurns(
  task: Task,
  detail: TaskDetailPayload | null,
  liveActivity: ActivityEntry[] = [],
  liveTools: ToolCallItem[] = [],
): ThreadTurn[] {
  const runs = sortRunsForTurns(detail?.runs ?? []);
  const userMsgs = (detail?.events ?? [])
    .filter((e) => e.kind === 'user_message' && (!e.metadata.approvalRedirectForRunId || e.metadata.approvalRedirectRunId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const allArtifacts = detail?.artifacts ?? [];

  if (runs.length === 0) {
    const firstMsg = userMsgs[0];
    return [{
      id: `turn-init:${task.id}`,
      index: 1,
      userText: firstMsg?.content || task.clarifiedGoal || task.intent || task.title,
      sourceChannel: firstMsg?.sourceChannel ?? 'web',
      createdAt: firstMsg?.createdAt ?? task.createdAt,
      runs: [],
      primaryRun: null,
      status: task.status === 'running' || task.status === 'queued'
        ? 'running'
        : task.status === 'waiting_approval' || task.status === 'waiting_continue'
          ? 'blocked'
          : task.status === 'failed' ? 'failed' : 'done',
      dispatchMeta: formatDispatchMeta([], task.workerProfile),
      activity: liveActivity,
      artifacts: allArtifacts,
      followUpMessages: userMsgs.slice(1).map(toFollowUpMessage),
      durationMs: null,
      summary: null,
      errorMessage: null,
    }];
  }

  // Group runs: merge by authoritative turnId OR parentRunId for resume_child
  const runGroups: Run[][] = [];
  const groupByTurnId = new Map<string, Run[]>();
  const groupByRunId = new Map<string, Run[]>();
  for (const run of runs) {
    let targetGroup: Run[] | undefined;
    if (run.turnId && groupByTurnId.has(run.turnId)) {
      targetGroup = groupByTurnId.get(run.turnId);
    } else if (run.triggerKind === 'resume_child') {
      targetGroup = (run.parentRunId && groupByRunId.get(run.parentRunId))
        || (runGroups.length > 0 ? runGroups[runGroups.length - 1] : undefined);
    }
    if (targetGroup) targetGroup.push(run);
    else { targetGroup = [run]; runGroups.push(targetGroup); }
    groupByRunId.set(run.id, targetGroup);
    if (run.turnId) groupByTurnId.set(run.turnId, targetGroup);
  }

  const artifactBuckets = attributeArtifactsToTurns(runGroups, allArtifacts);
  const usedAsPrimaryIds = new Set<string>();
  const runToTurnIdx = new Map<string, number>();
  runGroups.forEach((group, idx) => { for (const r of group) runToTurnIdx.set(r.id, idx); });

  const isFollowUpEvent = (m: TimelineEvent): boolean => {
    const mode = ((m.metadata ?? {}) as { followUpMode?: string }).followUpMode;
    return mode === 'steer' || mode === 'append' || Boolean(m.metadata.approvalRedirectForRunId || m.metadata.workerClarificationQuestionId);
  };

  // First pass: pick each turn's primary opening user_message safely
  const primaryMsgByTurn: Array<TimelineEvent | undefined> = runGroups.map((group, idx) => {
    const firstRun = group[0]!;
    const prevGroupStart = idx > 0 ? runGroups[idx - 1]![0]!.createdAt : null;
    const triggerText = firstRun.triggerInstruction?.trim() ?? '';
    const runTs = Date.parse(firstRun.createdAt);
    const matchesTriggerEvent = (m: TimelineEvent) => {
      if (usedAsPrimaryIds.has(m.id) || isFollowUpEvent(m)) return false;
      const meta = (m.metadata ?? {}) as { followUpStatus?: string };
      if (meta.followUpStatus === 'cancelled') return false;
      if (m.runId && m.runId !== firstRun.id) return false;
      if (m.runId === firstRun.id) return true;
      if (!triggerText || m.content.trim() !== triggerText) return false;
      if (firstRun.turnId && m.turnId === firstRun.turnId) return true;
      const msgTs = Date.parse(m.createdAt);
      return Number.isFinite(runTs) && Number.isFinite(msgTs) && Math.abs(msgTs - runTs) <= 5000;
    };
    if (idx === 0) {
      const candidate = userMsgs.find(
        (m) => !usedAsPrimaryIds.has(m.id) && !isFollowUpEvent(m) && m.createdAt <= firstRun.createdAt,
      ) ?? userMsgs.find(matchesTriggerEvent);
      if (candidate) usedAsPrimaryIds.add(candidate.id);
      return candidate;
    }
    const byRun = userMsgs.find((m) => !usedAsPrimaryIds.has(m.id) && m.steerConsumedByRunId === firstRun.id);
    const byTrigger = userMsgs.find(matchesTriggerEvent);
    const byWindow = [...userMsgs].reverse().find((m) => {
      if (usedAsPrimaryIds.has(m.id)) return false;
      const meta = (m.metadata ?? {}) as { followUpMode?: string; followUpStatus?: string };
      if (isFollowUpEvent(m) || meta.followUpStatus === 'cancelled') return false;
      if (m.runId && runToTurnIdx.has(m.runId) && runToTurnIdx.get(m.runId)! < idx) return false;
      return m.createdAt <= firstRun.createdAt && (!prevGroupStart || m.createdAt > prevGroupStart);
    });
    const matched = byRun ?? byTrigger ?? byWindow;
    if (matched) usedAsPrimaryIds.add(matched.id);
    return matched;
  });

  // Second pass: attach all remaining user_messages to their owning turn
  const followUpsByTurn: TurnFollowUpMessage[][] = runGroups.map(() => []);
  for (const m of userMsgs) {
    if (usedAsPrimaryIds.has(m.id)) continue;
    const meta = (m.metadata ?? {}) as { queuedForAfterRunId?: string; approvalRedirectRunId?: string };
    const turnIdxByTurnId = m.turnId ? runGroups.findIndex((g) => g.some((r) => r.turnId === m.turnId)) : -1;
    const targetIdx =
      (meta.approvalRedirectRunId ? runToTurnIdx.get(meta.approvalRedirectRunId) : undefined)
      ?? (m.steerConsumedByRunId ? runToTurnIdx.get(m.steerConsumedByRunId) : undefined)
      ?? (turnIdxByTurnId >= 0 ? turnIdxByTurnId : undefined)
      ?? (m.runId && runToTurnIdx.has(m.runId) ? runToTurnIdx.get(m.runId)! : undefined)
      ?? (meta.queuedForAfterRunId && runToTurnIdx.has(meta.queuedForAfterRunId) ? runToTurnIdx.get(meta.queuedForAfterRunId)! : undefined)
      ?? findTurnIdxByTimestamp(runGroups, m.createdAt);
    followUpsByTurn[targetIdx]!.push(toFollowUpMessage(m));
  }

  return runGroups.map((group, idx) => {
    const firstRun = group[0]!;
    const primaryRun = group.find((run) => run.id === task.activeRunId) ?? group[group.length - 1]!;
    const matchedMsg = primaryMsgByTurn[idx];
    const userText = firstRun.triggerInstruction?.trim()
      || matchedMsg?.content
      || (idx === 0 ? (task.clarifiedGoal || task.intent || task.title) : `第 ${idx + 1} 轮续跑`);

    const combinedActivity: ActivityEntry[] = [];
    for (let i = 0; i < group.length; i += 1) {
      const r = group[i]!;
      if (i > 0 && r.executorId !== group[i - 1]!.executorId) {
        combinedActivity.push({
          kind: 'dispatch',
          id: `dispatch:${r.id}`,
          runId: r.id,
          label: `切换执行器：${group[i - 1]!.executorId} → ${r.executorId}`,
        });
      }
      combinedActivity.push(...mergeLiveForRun(detail, r, liveActivity, liveTools));
    }

    const startTs = firstRun.startedAt ? Date.parse(firstRun.startedAt) : Date.parse(firstRun.createdAt);
    const endTs = primaryRun.finishedAt ? Date.parse(primaryRun.finishedAt) : Date.now();
    const durationMs = Number.isFinite(startTs) && Number.isFinite(endTs) ? Math.max(0, endTs - startTs) : null;

    return {
      id: `turn:${firstRun.id}`,
      index: idx + 1,
      userText,
      sourceChannel: matchedMsg?.sourceChannel ?? 'web',
      createdAt: firstRun.createdAt,
      runs: group,
      primaryRun,
      status: deriveTurnStatus(primaryRun),
      dispatchMeta: formatDispatchMeta(group, task.workerProfile),
      activity: combinedActivity,
      artifacts: artifactBuckets[idx] ?? [],
      followUpMessages: followUpsByTurn[idx] ?? [],
      durationMs,
      summary: primaryRun.summary ?? null,
      errorMessage: primaryRun.errorMessage ?? null,
      checkOutput: failedProjectCheckOutput(detail?.audit, primaryRun),
    };
  });
}

export function collectCumulativeFiles(artifacts: TaskArtifactPayload[]): CumulativeFileItem[] {
  const byPath = new Map<string, CumulativeFileItem>();
  const ordered = [...artifacts].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const latestSnapshot = new Map<string, TaskArtifactPayload>();
  for (const artifact of ordered) {
    if (artifact.diff?.ownedSnapshot && artifact.diff.worktreePath) latestSnapshot.set(artifact.diff.worktreePath, artifact);
  }
  for (const art of ordered) {
    const workspace = art.diff?.ownedSnapshot ? art.diff.worktreePath : undefined;
    if (workspace && (latestSnapshot.get(workspace) !== art || (art.diff?.files.length === 0 && !art.diff.truncated))) continue;
    if (art.kind === 'diff' && art.diff?.files && art.diff.files.length > 0) {
      for (const file of art.diff.files) {
        byPath.set(JSON.stringify([workspace, file.path]), {
          workspace, path: file.path, add: file.add, del: file.del,
          branch: art.diff.branch, baseRef: art.diff.baseRef,
          artifactTitle: art.title,
        });
      }
    } else if (art.filePath) {
      byPath.set(JSON.stringify([workspace, art.filePath]), {
        workspace, path: art.filePath, add: 0, del: 0,
        branch: art.diff?.branch, baseRef: art.diff?.baseRef,
        artifactTitle: art.title,
      });
    }
  }
  return Array.from(byPath.values());
}
