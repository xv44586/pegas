import { z } from 'zod';
import { TaskLivenessSnapshotSchema } from './watchdog.js';

export const ToolCategorySchema = z.enum([
  'read',
  'edit',
  'terminal',
  'test',
  'vision',
  'git',
  'recall',
  'media',
]);
export type ToolCategory = z.infer<typeof ToolCategorySchema>;

export const ToolStructuredResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('recall'),
    hits: z.array(z.object({ id: z.string(), scope: z.string(), score: z.string(), text: z.string() })),
  }),
  z.object({
    kind: z.literal('read'),
    file: z.string(),
    range: z.string(),
    lines: z.array(z.object({ no: z.number().int(), text: z.string(), hit: z.boolean().optional() })),
  }),
  z.object({
    kind: z.literal('edit'),
    file: z.string(),
    add: z.number().int().nonnegative(),
    del: z.number().int().nonnegative(),
    diff: z.array(z.object({ type: z.enum(['ctx', 'add', 'del']), text: z.string() })),
  }),
  z.object({
    kind: z.literal('test'),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    cases: z.array(z.object({ name: z.string(), status: z.enum(['pass', 'fail', 'running']), ms: z.string() })),
  }),
  z.object({
    kind: z.literal('vision'),
    viewport: z.string(),
    consoleErrors: z.number().int().nonnegative(),
    contrast: z.string(),
    path: z.string(),
  }),
  z.object({
    kind: z.literal('git'),
    branch: z.string(),
    base: z.string(),
    statusText: z.string(),
    files: z.array(z.object({ path: z.string(), add: z.number().int().nonnegative(), del: z.number().int().nonnegative() })).default([]),
  }),
  z.object({
    kind: z.literal('media'),
    format: z.string(),
    duration: z.string(),
    size: z.string(),
    transcript: z.string(),
  }),
  z.object({
    kind: z.literal('terminal'),
    cmd: z.string(),
    exitCode: z.number().int(),
    stdout: z.string(),
  }),
]);
export type ToolStructuredResult = z.infer<typeof ToolStructuredResultSchema>;

const SseSeqSchema = z.number().int().positive().optional();

export const SseMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('heartbeat'), at: z.string(), seq: SseSeqSchema }),
  z.object({ type: z.literal('timeline_updated'), eventId: z.string(), taskId: z.string().nullable(), seq: SseSeqSchema }),
  z.object({ type: z.literal('inbox_updated'), seq: SseSeqSchema }),
  z.object({ type: z.literal('approval_requested'), approvalId: z.string(), taskId: z.string(), summary: z.string(), seq: SseSeqSchema }),
  z.object({ type: z.literal('task_updated'), taskId: z.string(), status: z.string(), seq: SseSeqSchema }),
  z.object({ type: z.literal('run_delta'), taskId: z.string().nullable(), runId: z.string(), text: z.string(), seq: SseSeqSchema }),
  z.object({
    type: z.literal('run_progress_note'),
    taskId: z.string(),
    runId: z.string(),
    noteId: z.string(),
    text: z.string(),
    createdAt: z.string(),
    seq: SseSeqSchema,
  }),
  z.object({
    type: z.literal('run_tool'),
    taskId: z.string().nullable(),
    runId: z.string(),
    callId: z.string(),
    phase: z.enum(['start', 'end']),
    toolName: z.string(),
    category: ToolCategorySchema.optional(),
    preview: z.string(),
    resultSummary: z.string().optional(),
    progress: z.number().min(0).max(100).optional(),
    structured: ToolStructuredResultSchema.optional(),
    exitCode: z.number().int().nullable().optional(),
    seq: SseSeqSchema,
  }),
  z.object({
    type: z.literal('ops_log'),
    level: z.enum(['info', 'warn', 'error']).default('info'),
    source: z.string(),
    summary: z.string(),
    taskId: z.string().nullable().optional(),
    at: z.string(),
    seq: SseSeqSchema,
  }),
  z.object({
    type: z.literal('run_liveness'),
    snapshot: TaskLivenessSnapshotSchema,
    seq: SseSeqSchema,
  }),
]);
export type SseMessage = z.infer<typeof SseMessageSchema>;
