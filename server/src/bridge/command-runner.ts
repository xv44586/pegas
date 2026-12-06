import { spawn } from 'node:child_process';
import { z } from 'zod';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import { validateCommandInput } from './command-policy.js';
import { resolveToolPath } from './shell-path.js';

export const commandToolInputSchema = z.object({
  callId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/),
  tool: z.literal('run_command'),
  args: z.object({
    command: z.string().min(1).max(2000),
    timeoutSeconds: z.number().int().min(1).max(180).optional(),
    reason: z.string().max(400).optional(),
  }).strict(),
}).strict();

export type CommandToolHandler = (input: { command: string; timeoutSeconds?: number; reason?: string }) => Promise<CommandRunResult | { parked: true; message: string }>;

export async function dispatchCommandTool(handler: CommandToolHandler | undefined, args: z.infer<typeof commandToolInputSchema>['args']) {
  try {
    if (!handler) throw new HttpError(403, 'command_unavailable', 'This Run has no command execution access.');
    const outcome = await handler(args);
    if ('parked' in outcome) {
      return { result: { ok: false as const, error: 'workspace_edit_parked', message: outcome.message, parked: true as const }, outputPreview: outcome.message };
    }
    return {
      result: { ok: true as const, data: outcome },
      outputPreview: `Exit ${outcome.exitCode ?? 'null'}${outcome.timedOut ? ' (timeout)' : ''} in ${outcome.durationMs}ms.`,
    };
  } catch (error) {
    const message = error instanceof HttpError ? error.message : 'The workspace command could not be completed.';
    return { result: { ok: false as const, error: error instanceof HttpError ? error.code : 'command_exec_error', message }, outputPreview: message };
  }
}

export interface CommandRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

const DEFAULT_TIMEOUT_SEC = 60;
const MAX_TIMEOUT_SEC = 180;
const MAX_OUTPUT_BYTES = 32 * 1024;
const masker = new PrivacyMasker();

const STRIPPED_ENV_KEYS = new Set([
  'PEGAS_API_TOKEN',
  'PEGAS_RUN_CAP_FILE',
  'PEGAS_TELEGRAM_BOT_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
]);

function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || STRIPPED_ENV_KEYS.has(k) || k.startsWith('PEGAS_INTERNAL_')) continue;
    env[k] = v;
  }
  env.PATH = resolveToolPath(env);
  return env;
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid < 2) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
      // Best-effort cleanup when process already exited.
    }
  }
}

export async function runControlledCommand(params: {
  cwd: string;
  command: string;
  timeoutSeconds?: number;
  signal?: AbortSignal;
}): Promise<CommandRunResult> {
  const command = validateCommandInput(params.command);
  const timeoutSec = Math.max(1, Math.min(MAX_TIMEOUT_SEC, Math.floor(params.timeoutSeconds ?? DEFAULT_TIMEOUT_SEC)));
  const startedAt = Date.now();
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  // Use `-c` (non-login) so macOS `/etc/profile` (`path_helper`) does not reorder
  // `/opt/homebrew/bin` ahead of user-selected nvm/fnm/mise Node paths in `PATH`.
  const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];

  return new Promise<CommandRunResult>((resolve, reject) => {
    const child = spawn(shell, shellArgs, {
      cwd: params.cwd,
      env: sanitizedEnv(),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;

    const append = (bucket: Buffer[], chunk: Buffer) => {
      if (totalBytes >= MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - totalBytes;
      if (chunk.length > remaining) {
        bucket.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      } else {
        bucket.push(chunk);
        totalBytes += chunk.length;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => append(outChunks, chunk));
    child.stderr?.on('data', (chunk: Buffer) => append(errChunks, chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGTERM');
      setTimeout(() => killGroup(child.pid, 'SIGKILL'), 2000).unref();
    }, timeoutSec * 1000);
    timer.unref();

    const onAbort = () => {
      killGroup(child.pid, 'SIGTERM');
      setTimeout(() => killGroup(child.pid, 'SIGKILL'), 1500).unref();
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (error) => {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      reject(error);
    });

    child.once('close', (code) => {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: code,
        stdout: masker.mask(Buffer.concat(outChunks).toString('utf8')),
        stderr: masker.mask(Buffer.concat(errChunks).toString('utf8')),
        timedOut,
        truncated,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}
