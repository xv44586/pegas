import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { PrivacyMasker } from '../../domain/privacy-masker.js';
import type { AssembledContext, ExecutionRequest, ExecutorAdapter, ExecutorEvent, ExecutorHandle, ExecutorLlmBinding } from '../adapter.js';
import { classifyToolCategory, parseToolResult } from '../tool-result-parser.js';

export function buildCliTaskPrompt(context: AssembledContext): string {
  const sections: string[] = [context.taskBrief];
  if (context.upstreamDeliveries.length > 0) {
    const lines = context.upstreamDeliveries.map((u) => {
      const files = u.artifactPaths.length > 0 ? `\n  产物: ${u.artifactPaths.join(', ')}` : '';
      return `- [${u.title}] (${u.taskId}):\n  ${u.summary}${files}`;
    });
    sections.push(`## 上游 / 前序任务交付上下文\n${lines.join('\n')}`);
  }
  sections.push(formatPromptAttachments(context.attachments, context.taskBrief));
  return new PrivacyMasker().mask(sections.filter(Boolean).join('\n\n'));
}

export function formatPromptAttachments(attachments: AssembledContext['attachments'], taskText: string): string {
  const refs = (attachments ?? []).filter((attachment) => !taskText.includes(attachment.path));
  return refs.length ? `## 附件\n${refs.map((attachment) => `- ${attachment.originalName}: ${attachment.path}`).join('\n')}` : '';
}

export interface CliAdapterProfile {
  id: string;
  binary: string;
  buildArgs: (request: ExecutionRequest) => string[];
  parseLine: (line: string) => ExecutorEvent | null;
  postProcessEvent?: (ev: ExecutorEvent, request: ExecutionRequest) => ExecutorEvent;
  completeSummary?: (summary: string, request: ExecutionRequest, output: CliRunOutput) => Promise<string>;
  prepareRuntime?: (request: ExecutionRequest) => void;
  envAdjust?: (env: NodeJS.ProcessEnv, request?: ExecutionRequest) => void;
}

export interface CliRunOutput {
  startedAt: number;
  sessionRef: string | null;
  committedText: Array<{ text: string; truncated?: true }>;
}

const GLOBAL_PROVIDER_ENV_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'DEEPSEEK_API_KEY',
  'GEMINI_API_KEY',
];

export function applyIsolatedLlmEnv(env: NodeJS.ProcessEnv, binding?: ExecutorLlmBinding): void {
  if (!binding) return;
  for (const key of GLOBAL_PROVIDER_ENV_KEYS) {
    delete env[key];
  }
  env.PEGAS_LLM_PROTOCOL = binding.protocol;
  env.PEGAS_LLM_BASE_URL = binding.baseUrl;
  env.PEGAS_LLM_MODEL = binding.model;

  const key = binding.apiKey.trim();
  const base = binding.baseUrl.trim();
  if (binding.protocol === 'anthropic') {
    if (key) env.ANTHROPIC_API_KEY = key;
    if (base) env.ANTHROPIC_BASE_URL = base;
  } else if (binding.protocol === 'gemini') {
    if (key) env.GEMINI_API_KEY = key;
  } else {
    if (key) env.OPENAI_API_KEY = key;
    if (base) env.OPENAI_BASE_URL = base;
    if (key && /deepseek/i.test(`${binding.providerName} ${base} ${binding.model}`)) {
      env.DEEPSEEK_API_KEY = key;
    }
  }
}

export function buildEnrichedPath(basePath = process.env.PATH ?? ''): string {
  const home = homedir();
  const extra = [
    dirname(process.execPath),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const existing = basePath.split(delimiter).filter(Boolean);
  const merged: string[] = [];
  for (const dir of [...extra, ...existing]) {
    if (dir && !merged.includes(dir)) merged.push(dir);
  }
  return merged.join(delimiter);
}

function scrubHostEnv(
  base: NodeJS.ProcessEnv,
  request: ExecutionRequest,
  envAdjust?: (env: NodeJS.ProcessEnv, request?: ExecutionRequest) => void,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...base, PATH: buildEnrichedPath(base.PATH) };
  for (const key of ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY']) {
    delete clean[key];
  }
  clean.GIT_TERMINAL_PROMPT = '0';
  clean.GIT_CONFIG_NOSYSTEM = '1';
  clean.PEGAS_RUN_CAP_FILE = request.capabilityFilePath;
  clean.PEGAS_API_PORT = String(request.allocatedPorts.api);
  clean.PEGAS_WEB_PORT = String(request.allocatedPorts.web);
  clean.PEGAS_MANAGED_TOOLS = request.managedToolsPath;
  if (request.executorStateDir) {
    clean.PEGAS_EXECUTOR_STATE_DIR = request.executorStateDir;
  }
  if (request.mcpHubUrl) {
    clean.PEGAS_MCP_HUB_URL = request.mcpHubUrl;
  }
  envAdjust?.(clean, request);
  return clean;
}

export class CliSubprocessAdapter implements ExecutorAdapter {
  readonly id: string;

  constructor(private readonly profile: CliAdapterProfile) {
    this.id = profile.id;
  }

  getProfile(): CliAdapterProfile {
    return this.profile;
  }

  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    return new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: buildEnrichedPath(process.env.PATH) };
      this.profile.envAdjust?.(env);
      const p = spawn(this.profile.binary, ['--version'], { stdio: 'ignore', env });
      p.on('error', () => resolve({ ok: false, detail: `${this.profile.binary} not found in PATH` }));
      p.on('exit', (code) => resolve(code === 0 ? { ok: true, detail: `${this.profile.binary} ready` } : { ok: false, detail: `exit ${code}` }));
    });
  }

  async startRun(request: ExecutionRequest): Promise<ExecutorHandle> {
    this.profile.prepareRuntime?.(request);
    const args = this.profile.buildArgs(request);
    const startedAt = Date.now();
    const child = spawn(this.profile.binary, args, {
      cwd: request.workingDirectory,
      detached: true,
      env: scrubHostEnv(process.env, request, this.profile.envAdjust),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let spawnErr: Error | null = null;
    child.on('error', (err) => {
      spawnErr = err;
    });
    child.stdin.on('error', () => undefined);

    const stderrLines: string[] = [];
    const stdoutRaw: string[] = [];
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8').trim();
      if (text && stderrLines.length < 60) stderrLines.push(text);
    });

    const pgid = child.pid ?? process.pid;
    const parseProfileLine = this.profile.parseLine;
    const postProcessEvent = this.profile.postProcessEvent;
    const completeSummary = this.profile.completeSummary;
    const binaryName = this.profile.binary;
    const cmdLine = `${binaryName} ${args.join(' ')}`;

    return {
      pgid,
      async *events(): AsyncIterable<ExecutorEvent> {
        const callId = `cli-${Date.now().toString(36)}`;
        yield { type: 'tool_start', callId, toolName: 'bash', category: 'terminal', argsPreview: cmdLine.slice(0, 140), executorEnvelope: true };

        const rl = createInterface({ input: child.stdout });
        const activeCalls = new Map<string, { toolName: string; argsPreview: string }>();
        const cleanTextParts: string[] = [];
        const output: CliRunOutput = { startedAt, sessionRef: null, committedText: [] };
        let sawTerminal = false;

        try {
          for await (const line of rl) {
            if (stdoutRaw.length < 60) stdoutRaw.push(line);
            const rawEv = parseProfileLine(line) ?? parseSafe(line, (l) => (l ? { type: 'text_delta', text: `${l}\n` } : null));
            if (!rawEv) continue;
            const ev = postProcessEvent ? postProcessEvent(rawEv, request) : rawEv;
            if (ev.type === 'session_bound') output.sessionRef = ev.sessionRef;
            if (ev.type === 'approval_needed') {
              sawTerminal = true;
              yield ev;
              continue;
            }
            if (ev.type === 'text_delta') {
              if (completeSummary && ev.committed) {
                output.committedText.push(ev);
                const text = `${ev.text}\n\n`;
                cleanTextParts.push(text);
                yield { ...ev, text };
              } else {
                cleanTextParts.push(ev.text);
                yield ev;
              }
              continue;
            }
            if (ev.type === 'tool_start') {
              activeCalls.set(ev.callId, { toolName: ev.toolName, argsPreview: ev.argsPreview });
              yield { ...ev, executorEnvelope: undefined, category: ev.category ?? classifyToolCategory(ev.toolName) };
              continue;
            }
            if (ev.type === 'tool_end') {
              const started = activeCalls.get(ev.callId);
              activeCalls.delete(ev.callId);
              const parsed = started && !ev.structured
                ? parseToolResult(started.toolName, started.argsPreview, ev.outputPreview, ev.exitCode ?? (ev.ok ? 0 : 1))
                : null;
              yield parsed
                ? { ...ev, category: ev.category ?? parsed.category, resultSummary: ev.resultSummary ?? parsed.resultSummary, structured: parsed.structured }
                : ev;
              continue;
            }
            if (ev.type === 'completed' || ev.type === 'failed') sawTerminal = true;
            yield ev.type === 'completed' && completeSummary
              ? { ...ev, summary: await completeSummary(ev.summary, request, output) }
              : ev;
          }
        } catch {
          // Stream closed due to spawn error
        }

        const stderrText = stderrLines.join('\n').trim();
        const combinedOut = [stdoutRaw.join('\n').trim(), stderrText ? `[stderr]\n${stderrText}` : ''].filter(Boolean).join('\n').slice(0, 3000);

        if (spawnErr) {
          const msg = `Failed to launch "${binaryName}": ${spawnErr.message}`;
          yield { type: 'tool_end', callId, ok: false, exitCode: 127, outputPreview: msg };
          yield { type: 'failed', error: msg };
          return;
        }

        const exitCode = await new Promise<number | null>((resolve) => {
          if (child.exitCode !== null) resolve(child.exitCode);
          else {
            child.once('exit', (code) => resolve(code));
            child.once('error', () => resolve(1));
          }
        });

        yield {
          type: 'tool_end',
          callId,
          ok: exitCode === 0,
          exitCode: exitCode ?? 1,
          outputPreview: combinedOut || `(exit ${exitCode ?? 'unknown'}, no output)`,
        };

        if (!sawTerminal) {
          if (exitCode === 0) {
            const cleanSummary = cleanTextParts.join('').trim() || stdoutRaw.join('\n').trim() || 'CLI run completed.';
            const fallbackEv: ExecutorEvent = { type: 'completed', summary: cleanSummary };
            yield postProcessEvent ? postProcessEvent(fallbackEv, request) : fallbackEv;
          } else {
            const detail = stderrText || stdoutRaw.slice(-5).join('\n').trim();
            yield {
              type: 'failed',
              error: `${binaryName} exited with code ${exitCode ?? 'unknown'}\ncmd: ${cmdLine}\ncwd: ${request.workingDirectory}${detail ? `\n${detail.slice(0, 1200)}` : '\n(no stderr/stdout captured)'}`,
            };
          }
        }
      },
      async steer(instruction: string): Promise<void> {
        if (!child.killed && child.stdin.writable) {
          child.stdin.write(JSON.stringify({ type: 'steer', instruction }) + '\n');
        }
      },
      async resolveApproval(approvalId: string, decision: 'approved' | 'rejected', note?: string): Promise<void> {
        if (!child.killed && child.stdin.writable) {
          child.stdin.write(JSON.stringify({ type: 'approval', approvalId, decision, note }) + '\n');
        }
      },
      async cancel(): Promise<void> {
        if (!child.pid) return;
        try {
          process.kill(-pgid, 'SIGTERM');
        } catch {
          return;
        }
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => {
            const onExit = () => { clearTimeout(timer); resolve(); };
            const timer = setTimeout(() => { child.off('exit', onExit); resolve(); }, 1500);
            child.once('exit', onExit);
          });
        }
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // The process group already exited after SIGTERM.
        }
      },
    };
  }
}

function parseSafe(line: string, fallback: (l: string) => ExecutorEvent | null): ExecutorEvent | null {
  try {
    const obj = JSON.parse(line) as ExecutorEvent;
    if (obj && typeof obj.type === 'string') {
      const validTypes = new Set([
        'session_bound', 'text_delta', 'tool_start', 'tool_end', 'approval_needed',
        'artifact_produced', 'usage', 'completed', 'failed',
      ]);
      return validTypes.has(obj.type) ? obj : null;
    }
  } catch {
    return fallback(line);
  }
  return null;
}
