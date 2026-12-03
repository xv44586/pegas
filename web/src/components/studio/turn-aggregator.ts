import type { Run, Task, TimelineEvent } from '@pegas/contracts';
import type { TaskArtifactPayload, TaskDetailPayload } from '../../api/client.js';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { auditRowsToActivity, inferToolCategory, type ActivityEntry } from './run-activity-grouping.js';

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
}

export interface CumulativeFileItem {
  path: string;
  add: number;
  del: number;
  branch?: string;
  baseRef?: string;
  artifactTitle: string;
  lines: string[];
}

function mergeLiveForRun(
  detail: TaskDetailPayload | null,
  run: Run,
  liveActivity: ActivityEntry[],
  liveTools: ToolCallItem[],
): ActivityEntry[] {
  const fromAudit = auditRowsToActivity(detail?.audit ?? [], run.id);
  if (run.status !== 'running') return fromAudit;

  const existingToolCount = fromAudit.filter((e) => e.kind === 'tool').length;
  const matchingLiveAct = liveActivity.filter((a) => !a.runId || a.runId === run.id);
  if (matchingLiveAct.length > 0) {
    const existingIds = new Set(fromAudit.map((e) => e.id));
    const existingNotes = new Set(fromAudit.filter((e) => e.kind === 'note').map((e) => e.text.trim()));
    let skippedTools = 0;
    const extra = matchingLiveAct.filter((e) => {
      if (existingIds.has(e.id)) return false;
      if (e.kind === 'note') return !existingNotes.has(e.text.trim());
      if (e.kind === 'tool') {
        if (skippedTools < existingToolCount) {
          skippedTools += 1;
          return false;
        }
        return true;
      }
      return true;
    });
    return extra.length > 0 ? [...fromAudit, ...extra] : fromAudit;
  }

  const matchingTools = liveTools.filter((t) => !t.runId || t.runId === run.id);
  if (matchingTools.length <= existingToolCount) return fromAudit;
  const extraTools: ActivityEntry[] = matchingTools.slice(existingToolCount).map((t) => ({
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
  }));
  return [...fromAudit, ...extraTools];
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
  if (run.status === 'failed') return 'failed';
  return 'done';
}

function attributeArtifactsToTurns(runGroups: Run[][], artifacts: TaskArtifactPayload[]): TaskArtifactPayload[][] {
  const buckets: TaskArtifactPayload[][] = runGroups.map(() => []);
  if (runGroups.length === 0 || artifacts.length === 0) return buckets;

  const runToGroupIdx = new Map<string, number>();
  runGroups.forEach((group, idx) => {
    for (const r of group) runToGroupIdx.set(r.id, idx);
  });

  const sorted = [...artifacts].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const art of sorted) {
    if (art.runId && runToGroupIdx.has(art.runId)) {
      buckets[runToGroupIdx.get(art.runId)!]!.push(art);
      continue;
    }
    let targetIdx = 0;
    for (let i = runGroups.length - 1; i >= 0; i -= 1) {
      const groupStart = runGroups[i]![0]!.createdAt;
      if (art.createdAt >= groupStart) {
        targetIdx = i;
        break;
      }
    }
    buckets[targetIdx]!.push(art);
  }
  return buckets;
}

function toFollowUpMessage(ev: TimelineEvent): TurnFollowUpMessage {
  const meta = (ev.metadata ?? {}) as { followUpMode?: string; followUpStatus?: string };
  const mode = meta.followUpMode === 'append' ? 'append' : 'steer';
  const status = typeof meta.followUpStatus === 'string'
    ? meta.followUpStatus
    : ev.steerConsumedByRunId
      ? 'consumed'
      : mode === 'append'
        ? 'queued'
        : 'steered';
  return {
    id: ev.id,
    content: ev.content,
    mode,
    status,
    sourceChannel: ev.sourceChannel,
    createdAt: ev.createdAt,
  };
}

/**
 * Aggregates backend Task + Run[] + TimelineEvent[] into logical user-facing Turns.
 * - `resume_child` merges into the SAME logical Turn.
 * - Turn 1 only binds a user_message if its timestamp precedes/matches Turn 1 (preventing
 *   the backend 100-event cap from putting a recent follow-up onto Turn 1).
 * - Preserves live steers (`runId`/`steerConsumedByRunId`) and unconsumed queued appends.
 */
export function buildTaskTurns(
  task: Task,
  detail: TaskDetailPayload | null,
  liveActivity: ActivityEntry[] = [],
  liveTools: ToolCallItem[] = [],
): ThreadTurn[] {
  const runs = [...(detail?.runs ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const userMsgs = (detail?.events ?? [])
    .filter((e) => e.kind === 'user_message')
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
          : task.status === 'failed'
            ? 'failed'
            : 'done',
      dispatchMeta: formatDispatchMeta([], task.workerProfile),
      activity: liveActivity,
      artifacts: allArtifacts,
      followUpMessages: userMsgs.slice(1).map(toFollowUpMessage),
      durationMs: null,
      summary: null,
      errorMessage: null,
    }];
  }

  // Group runs: merge by authoritative turnId OR parentRunId for resume_child (handles pre-v2.7 null turnId)
  const runGroups: Run[][] = [];
  const groupByTurnId = new Map<string, Run[]>();
  const groupByRunId = new Map<string, Run[]>();
  for (const run of runs) {
    let targetGroup: Run[] | undefined;
    if (run.turnId && groupByTurnId.has(run.turnId)) {
      targetGroup = groupByTurnId.get(run.turnId);
    } else if (run.triggerKind === 'resume_child') {
      if (run.parentRunId && groupByRunId.has(run.parentRunId)) {
        targetGroup = groupByRunId.get(run.parentRunId);
      } else if (runGroups.length > 0) {
        targetGroup = runGroups[runGroups.length - 1];
      }
    }
    if (targetGroup) {
      targetGroup.push(run);
    } else {
      targetGroup = [run];
      runGroups.push(targetGroup);
    }
    groupByRunId.set(run.id, targetGroup);
    if (run.turnId) groupByTurnId.set(run.turnId, targetGroup);
  }

  const artifactBuckets = attributeArtifactsToTurns(runGroups, allArtifacts);
  const usedAsPrimaryIds = new Set<string>();
  const runToTurnIdx = new Map<string, number>();
  runGroups.forEach((group, idx) => {
    for (const r of group) runToTurnIdx.set(r.id, idx);
  });

  const isFollowUpEvent = (m: TimelineEvent): boolean => {
    const meta = (m.metadata ?? {}) as { followUpMode?: string };
    return meta.followUpMode === 'steer' || meta.followUpMode === 'append';
  };

  // First pass: pick each turn's primary opening user_message safely
  const primaryMsgByTurn: Array<TimelineEvent | undefined> = runGroups.map((group, idx) => {
    const firstRun = group[0]!;
    const prevGroupStart = idx > 0 ? runGroups[idx - 1]![0]!.createdAt : null;

    if (idx === 0) {
      // Guard against 100-event cap: only bind a pre-turn opening message, never a live steer/append
      const candidate = userMsgs.find(
        (m) => !usedAsPrimaryIds.has(m.id) && !isFollowUpEvent(m) && m.createdAt <= firstRun.createdAt,
      );
      if (candidate) usedAsPrimaryIds.add(candidate.id);
      return candidate;
    }

    const byRun = userMsgs.find(
      (m) => !usedAsPrimaryIds.has(m.id) && m.steerConsumedByRunId === firstRun.id,
    );
    const byWindow = [...userMsgs].reverse().find((m) => {
      if (usedAsPrimaryIds.has(m.id)) return false;
      const meta = (m.metadata ?? {}) as { followUpMode?: string; followUpStatus?: string };
      if (meta.followUpMode === 'steer' || meta.followUpStatus === 'cancelled') return false;
      if (m.runId && runToTurnIdx.has(m.runId) && runToTurnIdx.get(m.runId)! < idx) return false;
      return m.createdAt <= firstRun.createdAt && (!prevGroupStart || m.createdAt > prevGroupStart);
    });
    const matched = byRun ?? byWindow;
    if (matched) usedAsPrimaryIds.add(matched.id);
    return matched;
  });

  // Second pass: attach all remaining user_messages (live steers & queued appends) to their owning turn
  const followUpsByTurn: TurnFollowUpMessage[][] = runGroups.map(() => []);
  for (const m of userMsgs) {
    if (usedAsPrimaryIds.has(m.id)) continue;
    const meta = (m.metadata ?? {}) as { queuedForAfterRunId?: string; followUpStatus?: string };
    const turnIdxByTurnId = m.turnId
      ? runGroups.findIndex((g) => g.some((r) => r.turnId === m.turnId))
      : -1;
    const targetIdx =
      (turnIdxByTurnId >= 0 ? turnIdxByTurnId : undefined)
      ?? (m.steerConsumedByRunId && runToTurnIdx.has(m.steerConsumedByRunId) ? runToTurnIdx.get(m.steerConsumedByRunId)! : undefined)
      ?? (m.runId && runToTurnIdx.has(m.runId) ? runToTurnIdx.get(m.runId)! : undefined)
      ?? (meta.queuedForAfterRunId && runToTurnIdx.has(meta.queuedForAfterRunId) ? runToTurnIdx.get(meta.queuedForAfterRunId)! : undefined)
      ?? runGroups.length - 1;
    followUpsByTurn[targetIdx]!.push(toFollowUpMessage(m));
  }

  return runGroups.map((group, idx) => {
    const firstRun = group[0]!;
    const primaryRun = group[group.length - 1]!;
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
    };
  });
}

export function collectCumulativeFiles(artifacts: TaskArtifactPayload[]): CumulativeFileItem[] {
  const ordered = [...artifacts].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const byPath = new Map<string, CumulativeFileItem>();
  for (const art of ordered) {
    if (art.kind === 'diff' && art.diff?.files && art.diff.files.length > 0) {
      for (const file of art.diff.files) {
        byPath.set(file.path, {
          path: file.path,
          add: file.add,
          del: file.del,
          branch: art.diff.branch,
          baseRef: art.diff.baseRef,
          artifactTitle: art.title,
          lines: art.diff.lines ?? [],
        });
      }
    } else if (art.filePath) {
      byPath.set(art.filePath, {
        path: art.filePath,
        add: 0,
        del: 0,
        branch: art.diff?.branch,
        baseRef: art.diff?.baseRef,
        artifactTitle: art.title,
        lines: art.diff?.lines ?? [],
      });
    }
  }
  return Array.from(byPath.values());
}
