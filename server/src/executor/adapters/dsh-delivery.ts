import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';
import type { ExecutionRequest } from '../adapter.js';
import { detectBlockedOutcome } from '../run-manager-helpers.js';
import { parseWorkerBudgetProgress } from '../worker-step-budget.js';
import type { CliRunOutput } from './cli-subprocess-adapter.js';

const decompress = promisify(zstdDecompress);
const maxSessionBytes = 32 * 1024 * 1024;

export async function completeDshSummary(summary: string, request: ExecutionRequest, output: CliRunOutput): Promise<string> {
  if (!output.committedText.length || detectBlockedOutcome(summary) || parseWorkerBudgetProgress(summary, true)) {
    return summary;
  }

  const final = summary.trim();
  if (output.committedText.some((block) => block.truncated)) {
    const saved = await readSessionText(request, output, final);
    if (saved) return formatDelivery(saved);
  }

  const blocks = output.committedText.slice();
  // dsh repeats the last assistant message in the final frame, without the stdout size limit.
  // That message can contain more than one streamed text block.
  for (let index = blocks.length - 1, suffix = ''; index >= 0; index -= 1) {
    const block = blocks[index]!;
    suffix = block.text + suffix;
    if (suffix.trim() === final || (block.truncated && index === blocks.length - 1 && final.startsWith(suffix.trim()))) {
      blocks.length = index;
      break;
    }
    if (suffix.trim().length >= final.length) break;
  }
  const incomplete = blocks.some((block) => block.truncated)
    ? ['> dsh 截断了部分正文，未能从本次会话补齐。']
    : [];
  return formatDelivery([...blocks.map((block) => block.text), ...incomplete, final]);
}

function formatDelivery(messages: string[]): string {
  return messages
    .map((message) => message.trim())
    .filter((message) => message && !parseWorkerBudgetProgress(message, true))
    .join('\n\n');
}

async function readSessionText(request: ExecutionRequest, output: CliRunOutput, final: string): Promise<string[] | null> {
  const { sessionRef, startedAt } = output;
  if (!request.executorStateDir || !sessionRef || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionRef)) return null;

  try {
    const stateDir = await realpath(request.executorStateDir);
    const sessions = join(stateDir, 'sessions');
    if (await realpath(sessions) !== sessions) return null;
    const cwd = await realpath(request.workingDirectory);
    for (const project of await readdir(sessions, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const dir = join(sessions, project.name, sessionRef);
      const resolved = await realpath(dir).catch(() => null);
      if (resolved !== dir) continue;
      for (const name of ['session.v4.jsonl', 'session.v4.jsonl.zstd']) {
        const saved = await readSessionFile(join(dir, name)).catch(() => null);
        if (!saved) continue;
        const messages = await currentTurnText(saved, sessionRef, cwd, startedAt, final).catch(() => null);
        if (messages) return messages;
      }
    }
  } catch {
    // A missing or unreadable transcript leaves the stdout delivery available.
  }
  return null;
}

async function readSessionFile(path: string): Promise<string | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxSessionBytes) return null;
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length) return null;
    const decoded = path.endsWith('.zstd') ? await decompress(bytes, { maxOutputLength: maxSessionBytes }) : bytes;
    return decoded.toString('utf8');
  } finally {
    await file.close();
  }
}

interface DshSessionEvent {
  type?: string;
  surfaceOp?: string;
  time?: number;
  id?: string;
  version?: number;
  cwd?: string;
  data?: {
    reason?: { kind?: string };
    message?: { role?: string; content?: Array<{ type: string; text?: string }> };
  };
}

async function currentTurnText(
  log: string, sessionRef: string, cwd: string, startedAt: number, final: string,
): Promise<string[] | null> {
  const [firstLine, ...lines] = log.trimEnd().split('\n');
  if (!firstLine) return null;
  const header = JSON.parse(firstLine) as DshSessionEvent;
  if (header.type !== 'session' || header.version !== 4 || header.id !== sessionRef || !header.cwd) return null;
  if (await realpath(header.cwd) !== cwd) return null;

  const messages: string[] = [];
  let readingTurn = false;
  let completed = false;
  for (const line of lines) {
    const event = JSON.parse(line) as DshSessionEvent;
    if (event.type === 'turn/start') {
      readingTurn = typeof event.time === 'number' && event.time >= startedAt;
      if (readingTurn) {
        messages.length = 0;
        completed = false;
      }
    } else if (readingTurn && event.type === 'turn/end') {
      completed = event.data?.reason?.kind === 'completed';
      readingTurn = false;
    } else if (readingTurn && event.type === 'assistant/message' && event.surfaceOp === 'append') {
      const message = event.data?.message;
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
      const text = message.content.filter((block) => block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text).join('');
      if (text.trim()) messages.push(text);
    }
  }
  return completed && messages.at(-1)?.trim() === final ? messages : null;
}
