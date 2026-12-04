import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecutorEvent, ExecutorLlmBinding } from '../adapter.js';
import { applyIsolatedLlmEnv, buildCliTaskPrompt, CliSubprocessAdapter } from './cli-subprocess-adapter.js';
import { resolveStandardProviderSpec } from '../llm-binding.js';

export function buildPiModelsJson(binding: ExecutorLlmBinding): Record<string, unknown> {
  const spec = resolveStandardProviderSpec(binding);
  const modelId = binding.model.trim();
  return {
    providers: {
      [spec.providerKey]: {
        name: binding.providerName.trim() || spec.providerKey,
        baseUrl: spec.baseURL,
        api: spec.wireApi,
        apiKey: `$${spec.apiKeyEnv}`,
        models: [
          {
            id: modelId,
            name: modelId,
          },
        ],
      },
    },
  };
}

function extractPiText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    return val
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const rec = part as Record<string, unknown>;
          if (rec.type === 'text' && typeof rec.text === 'string') return rec.text;
          if (typeof rec.text === 'string') return rec.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('');
  }
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    if (rec.content !== undefined) return extractPiText(rec.content);
  }
  return '';
}

export function parsePiJsonLine(line: string): ExecutorEvent | null {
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

  if (type === 'session' || type === 'session_start') {
    const ref = String(obj.sessionId ?? obj.id ?? '');
    return ref ? { type: 'session_bound', sessionRef: ref } : null;
  }
  if (type === 'message_update') {
    const delta = obj.assistantMessageEvent as Record<string, unknown> | undefined;
    if (delta?.type === 'text_delta' && typeof delta.delta === 'string') {
      return { type: 'text_delta', text: delta.delta };
    }
    return null;
  }
  if (type === 'tool_execution_start' || type === 'tool_start') {
    const callId = String(obj.toolCallId ?? obj.callId ?? `pi-${Date.now().toString(36)}`);
    const toolName = String(obj.toolName ?? obj.name ?? 'tool');
    const args = obj.args ?? obj.argsPreview ?? '';
    return {
      type: 'tool_start',
      callId,
      toolName,
      argsPreview: typeof args === 'string' ? args.slice(0, 200) : JSON.stringify(args).slice(0, 200),
    };
  }
  if (type === 'tool_execution_end' || type === 'tool_end') {
    const callId = String(obj.toolCallId ?? obj.callId ?? `pi-${Date.now().toString(36)}`);
    const ok = obj.isError !== true && obj.ok !== false;
    const out = extractPiText(obj.result ?? obj.outputPreview ?? obj.content);
    return { type: 'tool_end', callId, ok, outputPreview: out.slice(0, 1500) };
  }
  if (type === 'agent_end') {
    const msgs = Array.isArray(obj.messages) ? obj.messages : [];
    const lastAssistant = [...msgs].reverse().find(
      (m) => m && typeof m === 'object' && (m as Record<string, unknown>).role === 'assistant',
    ) as Record<string, unknown> | undefined;
    const summary = lastAssistant ? extractPiText(lastAssistant.content) : '';
    return summary ? { type: 'completed', summary } : null;
  }
  if (type === 'error' || type === 'failed') {
    const err = extractPiText(obj.error ?? obj.message) || 'pi run failed';
    return { type: 'failed', error: err };
  }
  return null;
}

export function createPiAdapter(binary = 'pi'): CliSubprocessAdapter {
  return new CliSubprocessAdapter({
    id: 'pi',
    binary,
    prepareRuntime: (req) => {
      if (!req.executorStateDir) return;
      const agentDir = join(req.executorStateDir, 'agent');
      const sessionDir = join(req.executorStateDir, 'sessions');
      mkdirSync(agentDir, { recursive: true, mode: 0o700 });
      mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      if (req.llmBinding?.baseUrl && req.llmBinding?.model) {
        writeFileSync(
          join(agentDir, 'models.json'),
          JSON.stringify(buildPiModelsJson(req.llmBinding), null, 2),
          { mode: 0o600 },
        );
      }
    },
    buildArgs: (req) => {
      const args = ['--mode', 'json', '-p', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files'];
      if (req.executorStateDir) {
        args.push('--agent-dir', join(req.executorStateDir, 'agent'), '--session-dir', join(req.executorStateDir, 'sessions'));
      }
      if (req.llmBinding?.baseUrl && req.llmBinding?.model) {
        const spec = resolveStandardProviderSpec(req.llmBinding);
        args.push('--provider', spec.providerKey, '--model', req.llmBinding.model);
        args.push('--api-key', req.llmBinding.apiKey.trim() || 'local-gateway');
      }
      if (req.approvalPolicy === 'read_only') {
        args.push('--tools', 'read,grep,find,ls');
      }
      if (req.resumeSessionRef) {
        args.push('--session-id', req.resumeSessionRef);
      }
      args.push('--', buildCliTaskPrompt(req.context));
      return args;
    },
    envAdjust: (env, req) => {
      if (req?.executorStateDir) {
        env.PI_CODING_AGENT_DIR = join(req.executorStateDir, 'agent');
        env.PI_CODING_AGENT_SESSION_DIR = join(req.executorStateDir, 'sessions');
      }
      applyIsolatedLlmEnv(env, req?.llmBinding);
      if (req?.llmBinding) {
        const spec = resolveStandardProviderSpec(req.llmBinding);
        if (!env[spec.apiKeyEnv]) {
          env[spec.apiKeyEnv] = req.llmBinding.apiKey.trim() || 'local-gateway';
        }
      }
    },
    parseLine: parsePiJsonLine,
  });
}
