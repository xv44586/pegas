import { z } from 'zod';
import { WorkerProfileIdSchema } from './domain.js';

export const ROUTER_CONFIDENCE_THRESHOLD = 0.72;
export const retiredTeamCommandMessage = '团队模式已下线。请去掉 /team 后重新发送。';

export function isRetiredTeamCommand(text: string): boolean {
  return /^\/team(?:@[a-z0-9_]+)?(?=\s|$)/iu.test(text.trimStart());
}

export const DeliveryIntentSchema = z.enum(['steer', 'append', 'supersede']);
export type DeliveryIntent = z.infer<typeof DeliveryIntentSchema>;

export const Stage0CommandSchema = z.discriminatedUnion('command', [
  z.object({ command: z.literal('list_tasks') }).strict(),
  z.object({ command: z.literal('list_waiting'), schedulePage: z.number().int().min(1).optional() }).strict(),
  z.object({ command: z.literal('stop_all') }).strict(),
  z.object({ command: z.literal('cancel_task'), taskId: z.string().min(1) }).strict(),
]);
export type Stage0Command = z.infer<typeof Stage0CommandSchema>;

const confidence = z.number().min(0).max(1);
export const RouterDecisionV3Schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('chat'), confidence }).strict(),
  z.object({
    action: z.literal('create_task'),
    projectId: z.string().min(1).nullable(),
    title: z.string().trim().min(1).max(80),
    goal: z.string().trim().min(1).max(3_000),
    upstreamTaskIds: z.array(z.string().min(1)).max(12).default([]),
    confidence,
  }).strict(),
  z.object({
    action: z.literal('continue_task'),
    taskId: z.string().min(1),
    instruction: z.string().trim().min(1).max(3_000),
    confidence,
  }).strict(),
]);
export type RouterDecisionV3 = z.infer<typeof RouterDecisionV3Schema>;

export const RoutingClarificationChoiceSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create_task'), projectId: z.string().min(1).nullable().optional() }).strict(),
  z.object({ action: z.literal('continue_task'), taskId: z.string().min(1), expectedRunId: z.string().min(1).nullable().optional() }).strict(),
]);
export type RoutingClarificationChoice = z.infer<typeof RoutingClarificationChoiceSchema>;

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
    executionMode: z.literal('standard').default('standard'),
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
