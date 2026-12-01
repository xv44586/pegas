import type { ExecutorEvent } from '../adapter.js';
import { applyIsolatedLlmEnv, buildCliTaskPrompt, CliSubprocessAdapter } from './cli-subprocess-adapter.js';

function extractClaudeText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    return val
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const rec = part as Record<string, unknown>;
          if (typeof rec.text === 'string') return rec.text;
          if (rec.content !== undefined) return extractClaudeText(rec.content);
        }
        return '';
      })
      .filter(Boolean)
      .join('');
  }
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    if (rec.content !== undefined) return extractClaudeText(rec.content);
  }
  return '';
}

export function parseClaudeCodeJsonLine(line: string): ExecutorEvent | null {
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

  if (type === 'system') {
    const sessionId = typeof obj.session_id === 'string' ? obj.session_id.trim() : '';
    return sessionId ? { type: 'session_bound', sessionRef: sessionId } : null;
  }

  if (type === 'stream_event') {
    const ev = obj.event as Record<string, unknown> | undefined;
    if (ev?.type === 'content_block_delta') {
      const delta = ev.delta as Record<string, unknown> | undefined;
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        return { type: 'text_delta', text: delta.text };
      }
    }
    return null;
  }

  if (type === 'assistant') {
    const msg = obj.message as Record<string, unknown> | undefined;
    const content = Array.isArray(msg?.content) ? msg.content : [];
    const toolUse = content.find(
      (b): b is Record<string, unknown> => Boolean(b && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool_use'),
    );
    if (toolUse) {
      const callId = String(toolUse.id ?? `claude-${Date.now().toString(36)}`);
      const toolName = String(toolUse.name ?? 'tool');
      const input = toolUse.input ?? '';
      return {
        type: 'tool_start',
        callId,
        toolName,
        argsPreview: typeof input === 'string' ? input.slice(0, 200) : JSON.stringify(input).slice(0, 200),
      };
    }
    const text = extractClaudeText(content);
    return text ? { type: 'text_delta', text, committed: true } : null;
  }

  if (type === 'user') {
    const msg = obj.message as Record<string, unknown> | undefined;
    const content = Array.isArray(msg?.content) ? msg.content : [];
    const toolResult = content.find(
      (b): b is Record<string, unknown> => Boolean(b && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool_result'),
    );
    if (toolResult) {
      const callId = String(toolResult.tool_use_id ?? `claude-${Date.now().toString(36)}`);
      const ok = toolResult.is_error !== true;
      const out = extractClaudeText(toolResult.content);
      return { type: 'tool_end', callId, ok, outputPreview: out.slice(0, 1500) };
    }
    return null;
  }

  if (type === 'result') {
    const isError = obj.is_error === true || obj.subtype === 'error' || obj.subtype === 'error_during_execution';
    const summary = extractClaudeText(obj.result ?? obj.message ?? obj.error);
    if (isError) {
      return { type: 'failed', error: summary || 'claude_code run failed' };
    }
    return { type: 'completed', summary };
  }

  if (type === 'error') {
    const err = extractClaudeText(obj.error ?? obj.message) || 'claude_code error';
    return { type: 'failed', error: err };
  }

  return null;
}

export function createClaudeCodeAdapter(binary = 'claude'): CliSubprocessAdapter {
  return new CliSubprocessAdapter({
    id: 'claude_code',
    binary,
    buildArgs: (req) => [
      '-p',
      buildCliTaskPrompt(req.context),
      '--output-format',
      'stream-json',
      '--verbose',
      ...(req.resumeSessionRef ? ['--resume', req.resumeSessionRef] : []),
    ],
    envAdjust: (env, req) => {
      applyIsolatedLlmEnv(env, req?.llmBinding);
    },
    parseLine: parseClaudeCodeJsonLine,
  });
}
