import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ExecutionRequest, ExecutorEvent, ExecutorLlmBinding } from '../adapter.js';
import { applyIsolatedLlmEnv, buildCliTaskPrompt, CliSubprocessAdapter } from './cli-subprocess-adapter.js';
import { completeDshSummary } from './dsh-delivery.js';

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

export function detectSiblingWorktreesDir(cwd: string): string | null {
  try {
    const sibling = resolve(cwd, '..', 'worktrees');
    if (existsSync(sibling) && statSync(sibling).isDirectory()) {
      return sibling;
    }
  } catch {
    // Ignore filesystem stat errors on inaccessible parent paths
  }
  return null;
}

const SANDBOX_BLOCK_RE = /(?:BLOCKED|沙箱|禁用了权限审批|关闭了权限审批|权限审批被禁用|拒绝|允许写入的目录之外|outside.*workspace|permission denied|sandbox.*denied|writable root)/i;
const WORKTREE_MENTION_RE = /(?:\.\.\/worktrees(?:\/[A-Za-z0-9._-]+)?|[A-Za-z0-9._-]+\/worktrees(?:\/[A-Za-z0-9._-]+)?)/i;
const ABS_DIR_RE = /(\/[A-Za-z0-9._\-\/]+)/g;

export function detectDshSandboxBlock(
  text: string,
  cwd: string,
): { requestedDirs: string[]; summary: string; detail: string } | null {
  if (!text || !SANDBOX_BLOCK_RE.test(text)) return null;
  const hasPermissionSignal = /(沙箱|禁用了权限审批|关闭了权限审批|允许写入|outside.*workspace|sandbox|permission denied|writable root)/i.test(text);
  if (!hasPermissionSignal) return null;

  const normalizedCwd = resolve(cwd);
  const requested = new Set<string>();

  if (WORKTREE_MENTION_RE.test(text)) {
    const siblingWt = resolve(normalizedCwd, '..', 'worktrees');
    requested.add(siblingWt);
  }

  for (const m of text.matchAll(ABS_DIR_RE)) {
    const raw = m[1]?.replace(/[。，,;；)）\]】`]+$/, '');
    if (!raw || raw.length < 4) continue;
    const candidate = resolve(raw);
    if (candidate === normalizedCwd || candidate.startsWith(`${normalizedCwd}/`)) continue;
    // Normalize ../worktrees/<slug> up to ../worktrees so git worktree add can create the subdir
    const wtMatch = /^(.*\/worktrees)(?:\/[^/]+)?$/.exec(candidate);
    if (wtMatch?.[1]) {
      requested.add(wtMatch[1]);
      continue;
    }
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        requested.add(candidate);
      } else if (existsSync(dirname(candidate)) && statSync(dirname(candidate)).isDirectory()) {
        requested.add(dirname(candidate));
      }
    } catch {
      // Skip non-existent or inaccessible paths
    }
  }

  if (requested.size === 0) {
    const siblingWt = detectSiblingWorktreesDir(normalizedCwd);
    if (siblingWt) requested.add(siblingWt);
  }

  if (requested.size === 0) return null;
  const requestedDirs = Array.from(requested).slice(0, 4);
  return {
    requestedDirs,
    summary: `dsh 请求写入工作区外目录：${requestedDirs.join(', ')}`,
    detail: text.slice(0, 1200),
  };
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
  if (type === 'text') {
    const text = extractText(obj.text);
    if (!text) return null;
    return obj.truncated === true
      ? { type: 'text_delta', text, committed: true, truncated: true }
      : { type: 'text_delta', text, committed: true };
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

export function postProcessDshEvent(ev: ExecutorEvent, req: ExecutionRequest): ExecutorEvent {
  if (ev.type !== 'completed' && ev.type !== 'failed') return ev;
  const text = ev.type === 'completed' ? ev.summary : ev.error;
  const block = detectDshSandboxBlock(text, req.workingDirectory);
  if (!block) return ev;

  const alreadyGranted = new Set((req.grantedDirs ?? []).map((d) => resolve(d)));
  const pendingDirs = block.requestedDirs.filter((d) => !alreadyGranted.has(resolve(d)));
  if (pendingDirs.length === 0) return ev;

  const decisionContext = {
    background: `执行器 dsh 在 ${req.workingDirectory} 推进任务时，因沙箱默认仅允许写入主仓库而被拒绝访问外置目录。`,
    decision: `是否批准为本次任务追加可写目录（--add-dir ${pendingDirs.join(', ')}）并立即续跑？`,
    impact: '仅对当前任务生效，不放开宿主机全盘写入权限；批准后立即自动拉起续跑，拒绝则中止本次任务。',
    riskLevel: 'medium' as const,
    recommendedOption: '批准执行',
    options: ['批准执行', '拒绝'],
    rawDetail: block.detail,
  };

  return {
    type: 'approval_needed',
    approvalId: `apr-${randomUUID().slice(0, 8)}`,
    actionKind: 'system_change',
    summary: `dsh 请求追加可写目录：${pendingDirs.join(', ')}`,
    payloadPreview: JSON.stringify({ grantedDirs: pendingDirs, executorId: 'dsh', decisionContext }),
    decisionContext,
  };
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
      const addDirs = new Set<string>(req.grantedDirs ?? []);
      if (ap === 'workspace_auto') {
        const siblingWt = detectSiblingWorktreesDir(req.workingDirectory);
        if (siblingWt) addDirs.add(siblingWt);
      }

      const promptText = buildCliTaskPrompt(req.context);
      if (ap === 'read_only') {
        args.push('--permission-mode', 'read-only', '--approval-policy', 'ask', promptText);
      } else if (ap === 'workspace_auto') {
        if (addDirs.size > 0) {
          args.push('--permission-mode', 'workspace-write');
          for (const d of addDirs) args.push('--add-dir', d);
        }
        args.push('--approval-policy', 'never', promptText);
      } else {
        if (addDirs.size > 0) {
          args.push('--permission-mode', 'workspace-write');
          for (const d of addDirs) args.push('--add-dir', d);
        }
        args.push('--approval-policy', 'ask', promptText);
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
    postProcessEvent: postProcessDshEvent,
    completeSummary: completeDshSummary,
  });
}
