import type { Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import type { ActivityEntry } from './run-activity-grouping.js';

export interface LiveSlotState {
  stage: 'creating' | 'thinking' | 'narrating';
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

export function deriveLiveSlotState(params: {
  task: Task;
  started: boolean;
  tools: ToolCallItem[];
  activity: ActivityEntry[];
  progressEvents?: TimelineEvent[];
  liveness?: TaskLivenessSnapshot;
}): LiveSlotState {
  const { task, started, tools, activity, progressEvents = [], liveness } = params;

  // Latest narrative text from progress notes (SSE activity or timeline budget_progress).
  const latestNote = [...activity]
    .reverse()
    .find((entry) => entry.kind === 'note' && entry.text.trim().length > 0);
  const latestProgress = [...progressEvents]
    .reverse()
    .find((ev) => (!task.activeRunId || !ev.runId || ev.runId === task.activeRunId) && ev.content.trim().length > 0);
  const narrative = (latestNote && latestNote.kind === 'note' ? latestNote.text.trim() : null)
    ?? (latestProgress ? latestProgress.content.trim() : null);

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
      footerKind: runningToolText ? 'tool' : 'none',
      footerText: runningToolText,
      toolCount,
    };
  }

  if (runningToolText) {
    return {
      stage: 'narrating',
      narrative,
      placeholder: '正在思考…',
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
    placeholder: '正在思考…',
    footerKind: 'thinking',
    footerText: idleThinking,
    toolCount,
  };
}
