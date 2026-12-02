import type { Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import type { ActivityEntry } from './run-activity-grouping.js';

export interface LiveSlotState {
  stage: 'creating' | 'thinking' | 'tool_only' | 'narrating';
  narrative: string | null;
  placeholder: string;
  footerKind: 'none' | 'thinking' | 'tool';
  footerText: string | null;
  toolCount: number;
}

function formatRunningTool(toolName: string, argsPreview?: string): string {
  const cleanArgs = (argsPreview ?? '').replace(/\s+/g, ' ').trim();
  if (!cleanArgs) return `正在运行 ${toolName}`;
  if (cleanArgs.startsWith('{') || cleanArgs.startsWith('[')) {
    return `正在运行 ${toolName} · ${cleanArgs}`;
  }
  return `正在运行 ${cleanArgs}`;
}

function extractLatestDeltaParagraph(liveDelta?: string): string | null {
  if (!liveDelta) return null;
  const paragraphs = liveDelta
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !p.startsWith('{'));
  return paragraphs.length > 0 ? paragraphs[paragraphs.length - 1]! : null;
}

export function deriveLiveSlotState(params: {
  task: Task;
  started: boolean;
  tools: ToolCallItem[];
  activity: ActivityEntry[];
  progressEvents?: TimelineEvent[];
  hydratedNote?: string | null;
  liveDelta?: string;
  liveness?: TaskLivenessSnapshot;
}): LiveSlotState {
  const { task, started, tools, activity, progressEvents = [], hydratedNote, liveDelta, liveness } = params;

  // Latest narrative text: live SSE progress_note > budget_progress > hydrated audit progress_note > streaming delta.
  const latestNote = [...activity]
    .reverse()
    .find((entry) => entry.kind === 'note' && entry.text.trim().length > 0);
  const latestProgress = [...progressEvents]
    .reverse()
    .find((ev) => (!task.activeRunId || !ev.runId || ev.runId === task.activeRunId) && ev.content.trim().length > 0);
  const narrative = (latestNote && latestNote.kind === 'note' ? latestNote.text.trim() : null)
    ?? (latestProgress ? latestProgress.content.trim() : null)
    ?? (hydratedNote?.trim() || null)
    ?? extractLatestDeltaParagraph(liveDelta);

  // Latest currently-running tool call (prefer activity entry with argsPreview, fallback to tools).
  const runningActivityTool = [...activity]
    .reverse()
    .find((entry) => entry.kind === 'tool' && entry.status === 'running');
  const runningToolItem = [...tools].reverse().find((tool) => tool.status === 'running');

  const toolCount = Math.max(
    tools.length,
    activity.filter((entry) => entry.kind === 'tool').length,
  );

  const runningToolText = runningActivityTool && runningActivityTool.kind === 'tool'
    ? formatRunningTool(runningActivityTool.toolName, runningActivityTool.argsPreview)
    : runningToolItem
      ? formatRunningTool(runningToolItem.name, runningToolItem.args)
      : null;

  if (!narrative) {
    // Once a tool is actively running, immediately clear "正在思考…" so we never show both together.
    if (runningToolText) {
      return {
        stage: 'tool_only',
        narrative: null,
        placeholder: '',
        footerKind: 'tool',
        footerText: runningToolText,
        toolCount,
      };
    }
    if (!started && task.status === 'queued') {
      return {
        stage: 'creating',
        narrative: null,
        placeholder: '正在创建任务…',
        footerKind: 'none',
        footerText: null,
        toolCount,
      };
    }
    return {
      stage: 'thinking',
      narrative: null,
      placeholder: '正在思考…',
      footerKind: 'none',
      footerText: null,
      toolCount,
    };
  }

  if (runningToolText) {
    return {
      stage: 'narrating',
      narrative,
      placeholder: '',
      footerKind: 'tool',
      footerText: runningToolText,
      toolCount,
    };
  }

  // Narrative is present and worker is between tool calls -> calm "正在思考" footer.
  const idleThinking = liveness?.currentPhase && liveness.currentPhase !== 'thinking' && liveness.currentPhase !== 'running'
    ? liveness.currentPhase
    : '正在思考';
  return {
    stage: 'narrating',
    narrative,
    placeholder: '',
    footerKind: 'thinking',
    footerText: idleThinking,
    toolCount,
  };
}
