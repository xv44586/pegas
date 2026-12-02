import { z } from 'zod';
import { ExecutionModeSchema, WorkerProfileIdSchema } from './domain.js';

export const ROUTER_CONFIDENCE_THRESHOLD = 0.72;

const WorkspaceHintSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('git_worktree'), baseBranch: z.string().optional() }),
  z.object({ kind: z.literal('directory'), targetPath: z.string().optional() }),
  z.object({ kind: z.literal('none') }),
]);

export const RouterDecisionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('route_to_chat'),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    action: z.literal('direct_reply'),
    reply: z.string().min(1),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    action: z.literal('create_task'),
    needsClarification: z.boolean().default(false),
    clarificationQuestions: z.array(z.string()).max(2).default([]),
    projectId: z.string().nullable(),
    title: z.string().min(1).max(80),
    clarifiedGoal: z.string().nullable().default(null),
    workspaceHint: WorkspaceHintSchema.default({ kind: 'none' }),
    workerProfile: WorkerProfileIdSchema.default('general'),
    executionMode: ExecutionModeSchema.default('standard'),
    preferredCore: z.string().default('auto'),
    suggestedSkills: z.array(z.string()).max(3).default([]),
    upstreamTaskIds: z.array(z.string()).default([]),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    action: z.literal('continue_task'),
    taskId: z.string().min(1),
    subAction: z.enum([
      'answer_clarification',
      'steer_running',
      'append_running',
      'supersede_and_rerun',
      'reopen_unmerged',
      'follow_up_completed',
      'spawn_followup_task',
    ]),
    instruction: z.string().min(1),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    action: z.literal('manage_meta'),
    operation: z.enum(['reassign_project', 'cancel_task', 'list_active_tasks', 'list_waiting', 'stop_all']),
    taskId: z.string().nullable(),
    targetProjectId: z.string().nullable(),
    confidence: z.number().min(0).max(1),
  }),
]);

export type RouterDecision = z.infer<typeof RouterDecisionSchema>;
