import type { ApprovalActionKind, GuardedActionCategory, LastingWriteKind } from '@pegas/contracts';
import type { AutoGuardResult, GuardedActionRequest } from '../../domain/auto-guard.js';
import type { RunTaintTracker } from '../../domain/taint-tracker.js';
import type { ExecutionRequest } from '../adapter.js';

const DANGEROUS_SHELL_RE = /(?:^|\s|&&|;|\|)(rm\s|git\s+push|git\s+reset|sudo\s|chmod\s|chown\s|kill\s|pkill\s|mv\s)/i;
const READONLY_MCP_TOOL_RE = /(?:^|__|_)(?:get|list|read|search|find|query)(?:_|$)/i;
const DESK_FILE_RE = /(?:^|[/\\])DESK\.md$/i;
const PROFILE_FILE_RE = /(?:^|[/\\])profiles[/\\][^/\\]+\.md$/i;
const MEMORY_FILE_RE = /(?:^|[/\\])(?:manual|pinned)\.md$/i;

const EXTERNAL_OBS_TOOLS = new Set(['web_fetch', 'run_shell', 'read_file', 'call_tool']);
const SCHEDULE_TOOLS = new Set(['create_reminder', 'schedule_reminder', 'schedule_followup']);
const DESK_WRITE_TOOLS = new Set(['desk_write', 'desk_update', 'update_desk']);
const PROFILE_WRITE_TOOLS = new Set(['profile_write', 'profile_update', 'update_profile']);

export interface BuiltinToolClassification {
  category: GuardedActionCategory;
  lastingWriteKind?: LastingWriteKind;
  actionKind: ApprovalActionKind;
}

export function isExternalObservationTool(toolName: string): boolean {
  return EXTERNAL_OBS_TOOLS.has(toolName) || toolName.startsWith('mcp_') || toolName.includes('__');
}

export function seedRunTaintTracker(tracker: RunTaintTracker, request: ExecutionRequest): void {
  tracker.recordTrustedText(request.context.taskBrief);
  if (request.context.sections?.taskAndHistory) {
    tracker.recordTrustedText(request.context.sections.taskAndHistory);
  }
  if (request.context.projectSummary) {
    tracker.recordTrustedText(request.context.projectSummary);
  }
  if (request.context.userPreferences) {
    tracker.recordTrustedText(request.context.userPreferences);
  }
  if (request.context.sections?.manualAndPinned) {
    tracker.recordTrustedText(request.context.sections.manualAndPinned);
  }
  if (request.allowedConnectionIds.length > 0) {
    tracker.recordTrustedTargets(request.allowedConnectionIds);
  }
}

export function classifyBuiltinToolCall(
  toolName: string,
  args: Record<string, unknown>,
  outsideOnlyTargets: string[],
  scanTruncated = false,
): BuiltinToolClassification {
  const hasOutside = outsideOnlyTargets.length > 0;

  if (toolName === 'memory_save') {
    return {
      category: 'persistent_state_write',
      lastingWriteKind: 'memory',
      actionKind: hasOutside ? 'external_send' : 'system_change',
    };
  }
  if (SCHEDULE_TOOLS.has(toolName)) {
    return {
      category: 'persistent_state_write',
      lastingWriteKind: 'schedule',
      actionKind: hasOutside ? 'external_send' : 'system_change',
    };
  }
  if (DESK_WRITE_TOOLS.has(toolName)) {
    return {
      category: 'persistent_state_write',
      lastingWriteKind: 'desk',
      actionKind: hasOutside ? 'external_send' : 'system_change',
    };
  }
  if (PROFILE_WRITE_TOOLS.has(toolName)) {
    return {
      category: 'persistent_state_write',
      lastingWriteKind: 'profile',
      actionKind: hasOutside ? 'external_send' : 'system_change',
    };
  }

  if (toolName === 'write_file' || toolName === 'edit_file') {
    const filePath = String(args.path ?? '');
    if (DESK_FILE_RE.test(filePath)) {
      return { category: 'persistent_state_write', lastingWriteKind: 'desk', actionKind: 'system_change' };
    }
    if (PROFILE_FILE_RE.test(filePath)) {
      return { category: 'persistent_state_write', lastingWriteKind: 'profile', actionKind: 'system_change' };
    }
    if (MEMORY_FILE_RE.test(filePath)) {
      return { category: 'persistent_state_write', lastingWriteKind: 'memory', actionKind: 'system_change' };
    }
    return { category: 'workspace_write', actionKind: 'system_change' };
  }

  if (toolName === 'run_shell') {
    const command = String(args.command ?? '');
    if (DANGEROUS_SHELL_RE.test(command)) {
      return { category: 'destructive_fs', actionKind: 'destructive_fs' };
    }
    return {
      category: 'workspace_shell',
      actionKind: hasOutside ? 'external_send' : 'system_change',
    };
  }

  if (toolName === 'web_fetch') {
    return {
      category: hasOutside || scanTruncated ? 'external_network_write' : 'workspace_read',
      actionKind: 'external_send',
    };
  }

  if (toolName === 'call_tool' || toolName.startsWith('mcp_') || toolName.includes('__')) {
    const targetTool = toolName === 'call_tool' ? String(args.name ?? '') : toolName;
    if (!hasOutside && !scanTruncated && READONLY_MCP_TOOL_RE.test(targetTool)) {
      return { category: 'workspace_read', actionKind: 'external_send' };
    }
    return { category: 'external_mcp_write', actionKind: 'external_send' };
  }

  return { category: 'workspace_read', actionKind: 'system_change' };
}

export function buildBuiltinGuardRequest(params: {
  toolName: string;
  args: Record<string, unknown>;
  argsPreview: string;
  tracker: RunTaintTracker;
  ownerIntent: string;
  manualExcerpt?: string;
}): { request: GuardedActionRequest; actionKind: ApprovalActionKind } {
  const { toolName, args, argsPreview, tracker, ownerIntent, manualExcerpt } = params;
  const serializedArgs = JSON.stringify(args);
  const rawPayload = String(
    args.command ?? args.url ?? args.content ?? args.prompt ?? args.path ?? serializedArgs,
  );

  const taint = tracker.buildTaintContext(serializedArgs, { ownerIntentDigest: ownerIntent.slice(0, 500) });
  const classification = classifyBuiltinToolCall(toolName, args, taint.outsideOnlyTargets, taint.scanTruncated);
  if (classification.lastingWriteKind) taint.lastingWriteKind = classification.lastingWriteKind;

  return {
    actionKind: classification.actionKind,
    request: {
      category: classification.category,
      toolName,
      targetSummary: argsPreview,
      rawPayload,
      serializedArgs,
      taint,
      ownerIntent,
      manualExcerpt,
    },
  };
}

export function formatParkSummary(
  verdict: Extract<AutoGuardResult, { decision: 'park_for_approval' }>,
  toolName: string,
  argsPreview: string,
): string {
  const prefix = verdict.circuitTripped ? '[AUTO_GUARD_CIRCUIT] ' : '';
  return `${prefix}${verdict.reason} (${toolName}: ${argsPreview.slice(0, 80)})`;
}
