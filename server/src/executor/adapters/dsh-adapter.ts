import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecutorEvent, ExecutorLlmBinding } from '../adapter.js';
import { applyIsolatedLlmEnv, CliSubprocessAdapter } from './cli-subprocess-adapter.js';

interface StandardProviderSpec {
  providerKey: 'openai' | 'anthropic' | 'google';
  wireApi: string;
  apiKeyEnv: 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY' | 'GEMINI_API_KEY';
  baseURL: string;
}

export function resolveStandardProviderSpec(binding: ExecutorLlmBinding): StandardProviderSpec {
  const trimmed = binding.baseUrl.trim().replace(/\/+$/, '');
  if (binding.protocol === 'anthropic') {
    return {
      providerKey: 'anthropic',
      wireApi: 'anthropic-messages',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      baseURL: trimmed.replace(/\/v1$/i, ''),
    };
  }
  if (binding.protocol === 'gemini') {
    return {
      providerKey: 'google',
      wireApi: 'google-generative-ai',
      apiKeyEnv: 'GEMINI_API_KEY',
      baseURL: trimmed,
    };
  }
  return {
    providerKey: 'openai',
    wireApi: binding.protocol === 'openai-responses' ? 'openai-responses' : 'openai-completions',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: trimmed,
  };
}

function yamlQuote(val: string): string {
  return JSON.stringify(val);
}

export function buildDshLlmPatchYaml(binding: ExecutorLlmBinding): string {
  const spec = resolveStandardProviderSpec(binding);
  const modelId = binding.model.trim();
  return [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${spec.providerKey}:`,
    `        apiKeyEnv: ${spec.apiKeyEnv}`,
    `        api: ${yamlQuote(spec.wireApi)}`,
    `        baseURL: ${yamlQuote(spec.baseURL)}`,
    '        defaultContextWindow: 128000',
    '        defaultMaxTokens: 16384',
    '        models:',
    `          - id: ${yamlQuote(modelId)}`,
    `            name: ${yamlQuote(modelId)}`,
    '            contextWindow: 128000',
    '- id: agent-default-model',
    '  config:',
    `    provider: ${spec.providerKey}`,
    `    model: ${yamlQuote(modelId)}`,
    '',
  ].join('\n');
}

function extractText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          if (typeof rec.text === 'string') return rec.text;
          if (typeof rec.content === 'string') return rec.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('');
  }
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    if (typeof rec.content === 'string') return rec.content;
    if (Array.isArray(rec.content)) return extractText(rec.content);
  }
  return '';
}

export function parseDshJsonLine(line: string): ExecutorEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = String(obj.type ?? obj.event ?? '');
  if (!type) return null;

  if (type === 'session' || type === 'session_started' || type === 'session_ref') {
    const ref = String(obj.sessionId ?? obj.session_id ?? obj.ref ?? '');
    return ref ? { type: 'session_bound', sessionRef: ref } : null;
  }
  if (type === 'final') {
    const reason = obj.reason as { kind?: string; error?: { message?: string; code?: string } } | undefined;
    if (reason?.kind === 'error') {
      const msg = reason.error?.message || 'dsh run failed';
      return { type: 'failed', error: reason.error?.code ? `${reason.error.code}: ${msg}` : msg };
    }
    const text = extractText(obj.text ?? obj.summary ?? obj.message);
    return text ? { type: 'completed', summary: text } : null;
  }
  if (type === 'text_delta' || type === 'delta' || type === 'assistant_delta' || type === 'message_delta') {
    const text = extractText(obj.text ?? obj.delta ?? obj.content);
    return text ? { type: 'text_delta', text } : null;
  }
  if (type === 'assistant' || type === 'message' || type === 'final_message') {
    const text = extractText(obj.message ?? obj.content ?? obj.text);
    return text ? { type: 'text_delta', text: `${text}\n` } : null;
  }
  if (type === 'tool_start' || type === 'tool_call' || type === 'tool_use') {
    const callId = String(obj.callId ?? obj.call_id ?? obj.id ?? `dsh-${Date.now().toString(36)}`);
    const toolName = String(obj.toolName ?? obj.tool ?? obj.name ?? 'tool');
    const args = obj.argsPreview ?? obj.args ?? obj.input ?? '';
    return {
      type: 'tool_start',
      callId,
      toolName,
      argsPreview: typeof args === 'string' ? args.slice(0, 200) : JSON.stringify(args).slice(0, 200),
    };
  }
  if (type === 'tool_end' || type === 'tool_result') {
    const callId = String(obj.callId ?? obj.call_id ?? obj.id ?? `dsh-${Date.now().toString(36)}`);
    const ok = obj.ok !== false && obj.is_error !== true && !obj.error;
    const out = extractText(obj.outputPreview ?? obj.output ?? obj.result ?? obj.content ?? obj.error);
    return { type: 'tool_end', callId, ok, outputPreview: out.slice(0, 1500) };
  }
  if (type === 'completed' || type === 'result' || type === 'done' || type === 'run_completed') {
    const summary = extractText(obj.summary ?? obj.result ?? obj.message ?? obj.text);
    return summary ? { type: 'completed', summary } : null;
  }
  if (type === 'failed' || type === 'error' || type === 'run_failed') {
    const err = extractText(obj.error ?? obj.message) || 'dsh run failed';
    return { type: 'failed', error: err };
  }
  return null;
}

export function createDshAdapter(binary = 'dsh'): CliSubprocessAdapter {
  return new CliSubprocessAdapter({
    id: 'dsh',
    binary,
    prepareRuntime: (req) => {
      if (!req.executorStateDir) return;
      mkdirSync(join(req.executorStateDir, 'profiles'), { recursive: true, mode: 0o700 });
      if (req.llmBinding?.baseUrl && req.llmBinding?.model) {
        writeFileSync(
          join(req.executorStateDir, 'llm.patch.yml'),
          buildDshLlmPatchYaml(req.llmBinding),
          { mode: 0o600 },
        );
      }
    },
    buildArgs: (req) => {
      const args = ['--profile', 'headless'];
      if (req.executorStateDir && req.llmBinding?.baseUrl && req.llmBinding?.model) {
        args.push('--patch', join(req.executorStateDir, 'llm.patch.yml'));
      }
      args.push('--json');
      if (req.resumeSessionRef) {
        args.push('--session-id', req.resumeSessionRef);
      }
      const ap = req.approvalPolicy ?? 'ask';
      if (ap === 'read_only') {
        args.push('--permission-mode', 'read-only', '--approval-policy', 'ask', req.context.taskBrief);
      } else if (ap === 'workspace_auto') {
        args.push('--approval-policy', 'never', req.context.taskBrief);
      } else {
        args.push('--approval-policy', 'ask', req.context.taskBrief);
      }
      return args;
    },
    envAdjust: (env, req) => {
      if (env.all_proxy?.toLowerCase().startsWith('socks')) delete env.all_proxy;
      if (env.ALL_PROXY?.toLowerCase().startsWith('socks')) delete env.ALL_PROXY;
      if (req?.executorStateDir) {
        env.DSH_HOME = req.executorStateDir;
      }
      applyIsolatedLlmEnv(env, req?.llmBinding);
      if (req?.llmBinding) {
        const spec = resolveStandardProviderSpec(req.llmBinding);
        if (!env[spec.apiKeyEnv]) {
          env[spec.apiKeyEnv] = req.llmBinding.apiKey.trim() || 'local-gateway';
        }
      }
    },
    parseLine: parseDshJsonLine,
  });
}
