import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { MemoryCategorySchema, parseMemoryUntil } from '@pegas/contracts';
import { assertSafeProviderUrl } from '../domain/llm-client.js';
import type { MemoryService } from '../domain/memory-service.js';
import type { TransactionManager } from '../storage/db.js';
import type { MemoryRepository } from '../storage/repositories/memory-repo.js';
import { nextCronRun, normalizeScheduleInstant } from '../scheduler/schedule-time.js';
import { OpsRepository } from '../storage/repositories/ops-repo.js';

const execFileAsync = promisify(execFile);

export interface BuiltinToolResult {
  ok: boolean;
  exitCode: number;
  output: string;
}

export interface BuiltinToolContext {
  cwd: string;
  taskId: string | null;
  projectId: string | null;
  memories?: MemoryRepository;
  memoryService?: MemoryService;
  tx?: TransactionManager;
}

export const BUILTIN_TOOLS_PROMPT = [
  'Available local tools (return strictly JSON {"thought":"...","tool":"<name>","args":{...}} to call a tool, or {"final":"<Markdown answer>"} when finished):',
  '1. read_file: {"path": "relative or absolute path", "startLine": 1, "endLine": 120}',
  '2. write_file: {"path": "file path", "content": "full file content"}',
  '3. edit_file: {"path": "file path", "oldText": "exact snippet", "newText": "replacement"}',
  '4. list_dir: {"path": "directory path"}',
  '5. run_shell: {"command": "shell command to execute", "cwd": "optional dir"}',
  '6. web_fetch: {"url": "https://..."}',
  '7. memory_search: {"query": "keywords"}',
  '8. memory_save: {"content": "fact or preference to remember", "category": "preference|decision|fact|pitfall|rejected", "until": "optional YYYY-MM-DD or ISO-8601 expiry"}',
  '9. schedule_reminder: {"title": "reminder title", "cronOrRunAt": "ISO time (include offset for local time) or cron", "timezone": "optional IANA zone for cron, default UTC", "prompt": "action prompt"}',
].join('\n');

function resolveUserPath(rawPath: string, cwd: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return resolve(cwd, trimmed);
}

export async function executeBuiltinTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: BuiltinToolContext,
): Promise<BuiltinToolResult> {
  try {
    if (toolName === 'read_file') {
      const p = resolveUserPath(String(args.path ?? ''), ctx.cwd);
      if (!existsSync(p)) return { ok: false, exitCode: 1, output: `File not found: ${p}` };
      const lines = readFileSync(p, 'utf-8').split(/\r?\n/);
      const start = Math.max(1, Number(args.startLine ?? 1));
      const end = Math.min(lines.length, Number(args.endLine ?? start + 119));
      const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
      return { ok: true, exitCode: 0, output: slice || '(empty file)' };
    }

    if (toolName === 'write_file') {
      const p = resolveUserPath(String(args.path ?? ''), ctx.cwd);
      const content = String(args.content ?? '');
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content, 'utf-8');
      const preview = content.split(/\r?\n/).slice(0, 12).map((l) => `+ ${l}`).join('\n');
      return { ok: true, exitCode: 0, output: preview || `+ wrote ${content.length} bytes to ${p}` };
    }

    if (toolName === 'edit_file') {
      const p = resolveUserPath(String(args.path ?? ''), ctx.cwd);
      if (!existsSync(p)) return { ok: false, exitCode: 1, output: `File not found: ${p}` };
      const oldText = String(args.oldText ?? '');
      const newText = String(args.newText ?? '');
      const current = readFileSync(p, 'utf-8');
      if (!oldText || !current.includes(oldText)) {
        return { ok: false, exitCode: 1, output: `Target snippet not found in ${p}` };
      }
      writeFileSync(p, current.replace(oldText, newText), 'utf-8');
      const diff = [
        ...oldText.split(/\r?\n/).slice(0, 8).map((l) => `- ${l}`),
        ...newText.split(/\r?\n/).slice(0, 8).map((l) => `+ ${l}`),
      ].join('\n');
      return { ok: true, exitCode: 0, output: diff };
    }

    if (toolName === 'list_dir') {
      const p = resolveUserPath(String(args.path ?? '.'), ctx.cwd);
      if (!existsSync(p)) return { ok: false, exitCode: 1, output: `Directory not found: ${p}` };
      const entries = readdirSync(p).slice(0, 80).map((name) => {
        const full = join(p, name);
        const isDir = statSync(full).isDirectory();
        return `${isDir ? '[DIR] ' : '[FILE]'} ${name}`;
      });
      return { ok: true, exitCode: 0, output: entries.join('\n') || '(empty directory)' };
    }

    if (toolName === 'run_shell') {
      const cmd = String(args.command ?? '').trim();
      if (!cmd) return { ok: false, exitCode: 1, output: 'command is required' };
      const runCwd = args.cwd ? resolveUserPath(String(args.cwd), ctx.cwd) : ctx.cwd;
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'PEGAS_LLM_API_KEY', 'PEGAS_API_TOKEN']) delete env[k];
      try {
        const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', cmd], { cwd: runCwd, env, timeout: 20_000, maxBuffer: 512 * 1024 });
        const out = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n').slice(0, 4000);
        return { ok: true, exitCode: 0, output: out || '(exit 0, no output)' };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
        const out = [e.stdout?.trim(), e.stderr?.trim(), e.message].filter(Boolean).join('\n').slice(0, 4000);
        return { ok: false, exitCode: typeof e.code === 'number' ? e.code : 1, output: out };
      }
    }

    if (toolName === 'web_fetch') {
      const rawUrl = String(args.url ?? '').trim();
      const safeUrl = assertSafeProviderUrl(rawUrl);
      const res = await fetch(safeUrl, { redirect: 'follow', signal: AbortSignal.timeout(15_000) });
      const text = await res.text();
      const clean = text.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      return { ok: res.ok, exitCode: res.ok ? 0 : res.status, output: clean.slice(0, 3000) };
    }

    if (toolName === 'memory_search' && ctx.memories) {
      const q = String(args.query ?? '').trim();
      const hits = ctx.memories.searchActive(q, ctx.projectId, 6);
      if (hits.length === 0) return { ok: true, exitCode: 0, output: '(未命中相关长期记忆)' };
      return { ok: true, exitCode: 0, output: hits.map((h) => `#${h.id} [${h.scope}] (0.95): ${h.content}`).join('\n') };
    }

    if (toolName === 'memory_save') {
      if (!ctx.memoryService) {
        return { ok: false, exitCode: 1, output: 'Memory candidate service is unavailable. Could not save memory.' };
      }
      const content = String(args.content ?? '').trim();
      if (!content) return { ok: false, exitCode: 1, output: 'content is required' };
      let expiresAt: string | null = null;
      const rawExpiry = args.until !== undefined ? args.until : args.expiresAt;
      if (rawExpiry !== undefined && rawExpiry !== null) {
        if (typeof rawExpiry !== 'string') {
          return { ok: false, exitCode: 1, output: 'Invalid until value: expected YYYY-MM-DD or ISO-8601 string.' };
        }
        const parsedUntil = parseMemoryUntil(rawExpiry);
        if (!parsedUntil.ok) {
          return { ok: false, exitCode: 1, output: parsedUntil.error };
        }
        expiresAt = parsedUntil.expiresAt;
      }
      const now = new Date().toISOString();
      const cat = MemoryCategorySchema.safeParse(args.category);
      const id = `mem-${randomUUID().slice(0, 8)}`;
      const proposal = ctx.memoryService.proposeCandidate({
        id,
        scope: ctx.projectId ? 'project' : 'user',
        projectId: ctx.projectId,
        tier: 'pinned',
        category: cat.success ? cat.data : 'fact',
        content,
        sourceType: 'model_inferred',
        contentHash: '',
        keywords: '',
        sourceEventIds: [],
        deletedAt: null,
        expiresAt,
        archivedAt: null,
        sourceTaskId: ctx.taskId,
        supersededBy: null,
        lastRecalledAt: null,
        status: 'candidate',
        createdAt: now,
        updatedAt: now,
      });
      if (!proposal.accepted) {
        return { ok: false, exitCode: 1, output: proposal.reason ?? 'Rejected by memory security scan.' };
      }
      const untilNote = expiresAt ? ` [until ${expiresAt.slice(0, 10)}]` : '';
      return { ok: true, exitCode: 0, output: `Proposed memory candidate (pending user confirmation)${untilNote}.` };
    }

    if (toolName === 'schedule_reminder' && ctx.tx) {
      const title = String(args.title ?? '定时提醒').trim();
      const now = new Date();
      const cronOrRunAt = String(args.cronOrRunAt ?? new Date(now.getTime() + 3600_000).toISOString()).trim();
      const timezone = String(args.timezone ?? 'UTC').trim();
      const prompt = String(args.prompt ?? title).trim();
      const nextRunAt = normalizeScheduleInstant(cronOrRunAt) ?? nextCronRun(cronOrRunAt, now.toISOString(), timezone);
      const { id } = new OpsRepository(ctx.tx).createSchedule({
        projectId: ctx.projectId, kind: 'reminder', title, cronOrRunAt, nextRunAt,
        payload: { prompt, timezone }, dispatchMode: 'auto',
      });
      return { ok: true, exitCode: 0, output: `已创建定时提醒 ${id}：${title} (${nextRunAt})` };
    }

    return { ok: false, exitCode: 1, output: `Unknown or unavailable tool: ${toolName}` };
  } catch (err) {
    return { ok: false, exitCode: 1, output: err instanceof Error ? err.message : String(err) };
  }
}
