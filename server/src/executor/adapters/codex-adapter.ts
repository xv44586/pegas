import type { ExecutorEvent } from '../adapter.js';
import { applyIsolatedLlmEnv, buildCliTaskPrompt, CliSubprocessAdapter } from './cli-subprocess-adapter.js';

function previewArgs(item: Record<string, unknown>): string {
  const raw = item.command ?? item.arguments ?? item.path ?? item.query ?? item.input ?? '';
  if (typeof raw === 'string') return raw.slice(0, 200);
  try {
    return JSON.stringify(raw).slice(0, 200);
  } catch {
    return String(raw).slice(0, 200);
  }
}

function previewOutput(item: Record<string, unknown>): string {
  const raw = item.aggregated_output ?? item.output ?? item.result ?? item.text ?? item.error ?? '';
  if (typeof raw === 'string') return raw.slice(0, 1500);
  try {
    return JSON.stringify(raw).slice(0, 1500);
  } catch {
    return String(raw).slice(0, 1500);
  }
}

export function parseCodexJsonLine(line: string): ExecutorEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const type = String(obj.type ?? '');
  if (!type) return null;

  if (type === 'thread.started') {
    const threadId = typeof obj.thread_id === 'string' ? obj.thread_id.trim() : '';
    return threadId ? { type: 'session_bound', sessionRef: threadId } : null;
  }

  if (type === 'item.started') {
    const item = obj.item as Record<string, unknown> | undefined;
    if (!item) return null;
    const itemType = String(item.type ?? '');
    if (
      itemType === 'command_execution' ||
      itemType === 'mcp_tool_call' ||
      itemType === 'file_change' ||
      itemType === 'web_search'
    ) {
      const callId = String(item.id ?? `codex-${Date.now().toString(36)}`);
      const toolName = String(item.tool ?? item.name ?? itemType);
      return {
        type: 'tool_start',
        callId,
        toolName,
        argsPreview: previewArgs(item),
      };
    }
    return null;
  }

  if (type === 'item.completed') {
    const item = obj.item as Record<string, unknown> | undefined;
    if (!item) return null;
    const itemType = String(item.type ?? '');
    if (itemType === 'agent_message' || itemType === 'assistant_message') {
      const text = typeof item.text === 'string' ? item.text : '';
      return text ? { type: 'text_delta', text, committed: true } : null;
    }
    if (
      itemType === 'command_execution' ||
      itemType === 'mcp_tool_call' ||
      itemType === 'file_change' ||
      itemType === 'web_search'
    ) {
      const callId = String(item.id ?? `codex-${Date.now().toString(36)}`);
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
      const status = typeof item.status === 'string' ? item.status : '';
      const ok = status !== 'failed' && item.error == null && (exitCode === undefined || exitCode === 0);
      return {
        type: 'tool_end',
        callId,
        ok,
        ...(exitCode !== undefined ? { exitCode } : {}),
        outputPreview: previewOutput(item),
      };
    }
    return null;
  }

  if (type === 'turn.completed') {
    const usage = obj.usage as Record<string, unknown> | undefined;
    if (usage) {
      const inputTokens = Number(usage.input_tokens ?? 0) || 0;
      const outputTokens = Number(usage.output_tokens ?? 0) || 0;
      const cacheReadTokens = Number(usage.cached_input_tokens ?? 0) || 0;
      return {
        type: 'usage',
        provider: 'codex',
        model: typeof obj.model === 'string' && obj.model ? obj.model : 'codex',
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
      };
    }
    return null;
  }

  if (type === 'turn.failed' || type === 'error') {
    const errObj = obj.error as Record<string, unknown> | string | undefined;
    const msg =
      typeof errObj === 'string'
        ? errObj
        : typeof errObj?.message === 'string'
          ? errObj.message
          : typeof obj.message === 'string'
            ? obj.message
            : 'codex run failed';
    return { type: 'failed', error: msg };
  }

  return null;
}

export function createCodexAdapter(binary = 'codex'): CliSubprocessAdapter {
  return new CliSubprocessAdapter({
    id: 'codex',
    binary,
    buildArgs: (req) => ['exec', '--json', buildCliTaskPrompt(req.context)],
    envAdjust: (env, req) => {
      applyIsolatedLlmEnv(env, req?.llmBinding);
    },
    parseLine: parseCodexJsonLine,
  });
}
