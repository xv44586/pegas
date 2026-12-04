import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { PrivacyMasker } from '../../domain/privacy-masker.js';
import type { ExecutionRequest, ExecutorAdapter, ExecutorEvent, ExecutorHandle } from '../adapter.js';
import { resolveStandardProviderSpec } from '../llm-binding.js';
import { buildCliTaskPrompt, buildEnrichedPath } from './cli-subprocess-adapter.js';
import { buildPiModelsJson, resolvePiOpenAiChatBaseUrl } from './pi-model.js';
import { readRpcLines } from './pi-rpc-lines.js';
import { findPiResumeFile, piTaskDirectory, recordPiSessionBinding } from './pi-rpc-session.js';

const execFileAsync = promisify(execFile);
const PI_RPC_VERSION = '1.7.0';
const RESPONSE_TIMEOUT_MS = 120_000;
const processEnv = () => ({ PATH: buildEnrichedPath() });

const replySchema = z.object({
  id: z.string(),
  command: z.string(),
  success: z.boolean(),
  data: z.record(z.unknown()).optional(),
});
const assistantSchema = z.object({
  role: z.literal('assistant'),
  stopReason: z.string(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: z.object({
    input: z.number().int().nonnegative(), output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(), cacheWrite: z.number().int().nonnegative(),
    cost: z.object({ total: z.number().nonnegative(), totalFromProvider: z.boolean().optional() }).optional(),
  }).optional(),
});

export function createPiRpcAdapter(binary = 'pi'): ExecutorAdapter {
  return {
    id: 'pi',
    async healthCheck() {
      try {
        const { stdout } = await execFileAsync(binary, ['--version'], { env: processEnv(), timeout: 5000 });
        if (stdout.trim() === PI_RPC_VERSION) return { ok: true };
        return { ok: false, detail: `V3 Pi RPC requires Pi ${PI_RPC_VERSION}.` };
      } catch {
        return { ok: false, detail: 'V3 Pi RPC executable is unavailable.' };
      }
    },
    startRun: startPiRpcRun.bind(null, binary),
  };
}

async function startPiRpcRun(binary: string, request: ExecutionRequest): Promise<ExecutorHandle> {
  const { executorStateDir, llmBinding, taskId } = request;
  if (!executorStateDir || !taskId || llmBinding?.protocol !== 'openai-chat' || !llmBinding.model.trim()) {
    throw new Error('V3 Pi RPC requires a task workspace and an OpenAI Chat model binding.');
  }
  if ((llmBinding.authMode && llmBinding.authMode !== 'bearer') || Object.keys(llmBinding.customHeaders ?? {}).length > 0) {
    throw new Error('V3 Pi RPC requires the validated OpenAI Chat bearer binding without custom headers.');
  }
  const binding = { ...llmBinding, baseUrl: resolvePiOpenAiChatBaseUrl(llmBinding.baseUrl, llmBinding.model) };
  const spec = resolveStandardProviderSpec(binding);
  const taskDir = piTaskDirectory(executorStateDir, taskId);
  const sessionDir = join(taskDir, 'sessions');
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const requestedSession = request.resumeSessionRef;
  const resumeFile = requestedSession && await findPiResumeFile(sessionDir, requestedSession, binding);
  const agentDir = await mkdtemp(join(taskDir, 'agent-'));
  try {
    await writeFile(join(agentDir, 'models.json'), JSON.stringify(buildPiModelsJson(binding)), { mode: 0o600 });
  } catch {
    await rm(agentDir, { recursive: true, force: true });
    throw new Error('Pi RPC could not prepare its model configuration.');
  }
  const child = spawn(binary, [
    '--mode', 'rpc', '--provider', spec.providerKey, '--model', binding.model,
    '--agent-dir', agentDir, '--session-dir', sessionDir,
    '--no-tools', '--no-mcp', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates',
    ...(resumeFile ? ['--session', resumeFile] : []),
  ], {
    cwd: request.workingDirectory,
    detached: process.platform !== 'win32',
    env: { ...processEnv(), HOME: agentDir, USERPROFILE: agentDir, [spec.apiKeyEnv]: binding.apiKey || 'local-gateway' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pendingSteers = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  let active = false;
  let processFailed = false;
  child.on('error', () => { processFailed = true; });
  child.stdin.on('error', () => { processFailed = true; });
  const close = new Promise<number | null>((resolve) => child.once('close', resolve)).then(async (code) => {
    active = false;
    for (const pending of pendingSteers.values()) pending.reject(new Error('Pi stopped before accepting the instruction.'));
    pendingSteers.clear();
    await rm(agentDir, { recursive: true, force: true });
    return code;
  });
  try {
    await once(child, 'spawn');
  } catch {
    await close;
    throw new Error('Pi RPC could not start.');
  }
  const pid = child.pid;
  if (pid === undefined) throw new Error('Pi RPC did not provide a process identity.');
  const signal = (name: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (process.platform === 'win32') child.kill(name);
      else process.kill(-pid, name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ESRCH' && code !== 'EPERM') throw error;
      // The group can disappear before Node receives the child's exit event.
      child.kill(name);
    }
  };
  const timeout = setTimeout(() => signal('SIGKILL'), RESPONSE_TIMEOUT_MS);
  void close.then(() => clearTimeout(timeout), () => clearTimeout(timeout));
  let cancelling: Promise<void> | undefined;
  function cancel(): Promise<void> {
    return cancelling ??= (async () => {
      active = false;
      signal('SIGTERM');
      const escalation = setTimeout(() => signal('SIGKILL'), 1000);
      try {
        await close;
      } finally {
        clearTimeout(escalation);
      }
    })();
  }
  const send = (id: string, type: string, message?: string) => {
    child.stdin.write(JSON.stringify({ id, type, message }) + '\n');
  };
  const masker = new PrivacyMasker();
  let nextSteer = 0;
  let consumed = false;
  return {
    pgid: pid,
    cancel,
    async steer(instruction) {
      if (!active || !child.stdin.writable) throw new Error('Pi is no longer accepting live instructions.');
      const id = `steer-${++nextSteer}`;
      await new Promise<void>((resolve, reject) => {
        pendingSteers.set(id, { resolve, reject });
        send(id, 'steer', masker.mask(instruction));
      });
    },
    async resolveApproval() {
      throw new Error('Approve a parked operation through the Pegas approval service.');
    },
    async *events(): AsyncGenerator<ExecutorEvent> {
      if (consumed) throw new Error('Pi RPC events already have a consumer.');
      consumed = true;
      if (cancelling) return;
      let sessionId: string | undefined;
      let accepted = false;
      let settled = false;
      let summary = '';
      let settledNormally = false;
      try {
        send('session', 'get_state');
        for await (const line of readRpcLines(child.stdout)) {
          const event = JSON.parse(line);
          if (event.type === 'response') {
            const reply = replySchema.parse(event);
            if (reply.id === 'session') {
              const state = z.object({ sessionId: z.string(), sessionFile: z.string() }).parse(reply.data);
              if (sessionId || reply.command !== 'get_state' || !reply.success
                || (resumeFile && (state.sessionId !== requestedSession || resolve(state.sessionFile) !== resolve(resumeFile)))) {
                throw new Error('Pi failed to bind the expected session.');
              }
              await recordPiSessionBinding(sessionDir, state.sessionId, state.sessionFile, binding);
              sessionId = state.sessionId;
              yield { type: 'session_bound', sessionRef: sessionId };
              if (cancelling) return;
              const prompt = [
                request.context.sections?.manualAndPinned,
                request.context.sections?.taskAndHistory ?? buildCliTaskPrompt(request.context),
                'This Pi candidate has no execution tools. Answer from the context provided.',
              ].filter(Boolean).join('\n\n');
              send('prompt', 'prompt', masker.mask(prompt));
            } else if (reply.id === 'prompt') {
              if (!sessionId || accepted || reply.command !== 'prompt' || !reply.success || reply.data?.disposition !== 'started') {
                throw new Error('Pi rejected the run prompt.');
              }
              accepted = active = true;
            } else {
              const pending = pendingSteers.get(reply.id);
              if (pending) {
                pendingSteers.delete(reply.id);
                if (reply.success && reply.command === 'steer' && reply.data?.disposition === 'queued') pending.resolve();
                else pending.reject(new Error('Pi did not accept the live instruction.'));
              }
            }
          } else if (event.type === 'message_end' && accepted && !settled && event.message?.role === 'assistant') {
            const message = assistantSchema.parse(event.message);
            settledNormally = message.stopReason === 'stop';
            summary = masker.mask(message.content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join(''));
            if (message.usage) {
              const { input, output, cacheRead, cacheWrite, cost } = message.usage;
              yield {
                type: 'usage', provider: binding.providerName, model: binding.model,
                inputTokens: input + cacheRead + cacheWrite, outputTokens: output,
                cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
                estimatedCostUsd: cost?.totalFromProvider ? cost.total : undefined,
              };
            }
          } else if (event.type === 'agent_settled' && accepted && !settled) {
            active = false;
            settled = event.aborted === false;
            child.stdin.end();
          } else if (event.type === 'tool_execution_start') {
            throw new Error('An unexpected tool was requested in the Pi candidate.');
          }
        }
        const code = await close;
        if (cancelling) return;
        if (processFailed || code !== 0 || !accepted || !settled || !settledNormally || !summary.trim()) {
          yield { type: 'failed', error: 'Pi RPC ended without a complete model reply.' };
          return;
        }
        yield { type: 'completed', summary };
      } catch {
        if (!cancelling) {
          await cancel();
          yield { type: 'failed', error: 'Pi RPC returned an invalid or incomplete response.' };
        }
      } finally {
        await cancel();
      }
    },
  };
}
