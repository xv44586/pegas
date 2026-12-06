import type { ResolvedApproval, Run } from '@pegas/contracts';
import type { TaskArtifactPayload } from '../../api/client.js';
import type { ActivityEntry, ActivityNoteEntry } from './run-activity-grouping.js';
import type { ThreadTurn, TurnFollowUpMessage } from './turn-aggregator.js';

export interface TurnRejectionSegment {
  id: string;
  runs: Run[];
  activity: ActivityEntry[];
  notes: ActivityNoteEntry[];
  artifacts: TaskArtifactPayload[];
  decisions: ResolvedApproval[];
  rejectionMessage: TurnFollowUpMessage | null;
  isFinal: boolean;
}

export function buildRejectionSegments(
  turn: ThreadTurn,
  decisions: ResolvedApproval[],
  artifacts: TaskArtifactPayload[],
): { segments: TurnRejectionSegment[]; remainingFollowUps: TurnFollowUpMessage[] } | null {
  if (!decisions.some((decision) => decision.status === 'rejected')) return null;

  const consumedFollowUpIds = new Set<string>();
  const consumedArtifactIds = new Set<string>();
  const segments: TurnRejectionSegment[] = [];
  let currentRuns: Run[] = [];

  const flushSegment = (runs: Run[], rejectedDecision: ResolvedApproval | null, isFinal: boolean) => {
    const runIds = new Set(runs.map((run) => run.id));
    const activity = turn.activity.filter((entry) => runIds.has(entry.runId));
    const notes = activity.filter((entry): entry is ActivityNoteEntry => entry.kind === 'note');
    const segDecisions = decisions.filter((decision) => runIds.has(decision.runId));
    const segArtifacts = artifacts.filter((artifact) => {
      if (consumedArtifactIds.has(artifact.id)) return false;
      if (artifact.runId && runIds.has(artifact.runId)) {
        consumedArtifactIds.add(artifact.id);
        return true;
      }
      if (isFinal) {
        consumedArtifactIds.add(artifact.id);
        return true;
      }
      return false;
    });

    let rejectionMessage: TurnFollowUpMessage | null = null;
    if (rejectedDecision) {
      const matched = turn.followUpMessages.find(
        (fu) => !consumedFollowUpIds.has(fu.id)
          && (fu.approvalRejectionId === rejectedDecision.id || fu.approvalRejectionForRunId === rejectedDecision.runId),
      );
      if (matched) {
        consumedFollowUpIds.add(matched.id);
        rejectionMessage = matched;
      } else if (rejectedDecision.resolutionNote?.trim()) {
        rejectionMessage = {
          id: `rejection:${rejectedDecision.id}`,
          content: rejectedDecision.resolutionNote.trim(),
          mode: 'steer',
          status: 'approval_rejected',
          sourceChannel: 'web',
          createdAt: rejectedDecision.resolvedAt ?? runs[runs.length - 1]?.finishedAt ?? turn.createdAt,
          approvalRejectionId: rejectedDecision.id,
          approvalRejectionForRunId: rejectedDecision.runId,
        };
      }
    }

    segments.push({
      id: `${turn.id}:seg:${runs[0]?.id ?? segments.length}`,
      runs,
      activity,
      notes,
      artifacts: segArtifacts,
      decisions: segDecisions,
      rejectionMessage,
      isFinal,
    });
  };

  for (let i = 0; i < turn.runs.length; i += 1) {
    const run = turn.runs[i]!;
    currentRuns.push(run);
    const rejected = decisions.find((decision) => decision.runId === run.id && decision.status === 'rejected') ?? null;
    if (rejected) {
      flushSegment(currentRuns, rejected, i === turn.runs.length - 1);
      currentRuns = [];
    }
  }
  if (currentRuns.length > 0) {
    flushSegment(currentRuns, null, true);
  }

  return {
    segments,
    remainingFollowUps: turn.followUpMessages.filter((fu) => !consumedFollowUpIds.has(fu.id)),
  };
}
