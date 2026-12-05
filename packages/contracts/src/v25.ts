import { z } from 'zod';

export const AutomationDispatchModeSchema = z.enum(['off', 'auto']);
export const RunPrioritySchema = z.enum(['human', 'background']);

export const BridgeHandbackInputSchema = z.object({
  eventId: z.string().regex(/^ev-[a-zA-Z0-9_-]{1,100}$/),
}).strict();

export const WorkerHandbackReceiptSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
  originEventId: z.string().min(1),
  title: z.string(),
  preview: z.string(),
});

export const WorkerSlotStatusSchema = z.object({
  maxRegularSlots: z.number().int().min(1),
  humanReservedSlots: z.number().int().min(0),
  activeRegular: z.number().int().min(0),
  activeHumanEmergency: z.number().int().min(0),
  queuedHuman: z.number().int().min(0),
  queuedBackground: z.number().int().min(0),
});

export const ProfileDiffLineSchema = z.object({
  kind: z.enum(['context', 'add', 'remove']),
  text: z.string(),
});

export const RoleProfileSummaryV25Schema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  maxDepth: z.number().int().min(0).max(1),
  isBuiltin: z.boolean(),
  baseVersion: z.string().nullable(),
  latestDefaultVersion: z.string().nullable(),
  isCustomized: z.boolean(),
  defaultUpdated: z.boolean(),
  content: z.string(),
  defaultContent: z.string().nullable(),
  diffLines: z.array(ProfileDiffLineSchema).default([]),
});

export const UpdateProfileInputSchema = z.object({
  content: z.string().min(1).max(65536),
});

export const ResolveProfileDefaultInputSchema = z.object({
  action: z.enum(['keep_user', 'adopt_default']),
});

export type AutomationDispatchMode = z.infer<typeof AutomationDispatchModeSchema>;
export type RunPriority = z.infer<typeof RunPrioritySchema>;
export type BridgeHandbackInput = z.infer<typeof BridgeHandbackInputSchema>;
export type WorkerHandbackReceipt = z.infer<typeof WorkerHandbackReceiptSchema>;
export type WorkerSlotStatus = z.infer<typeof WorkerSlotStatusSchema>;
export type ProfileDiffLine = z.infer<typeof ProfileDiffLineSchema>;
export type RoleProfileSummaryV25 = z.infer<typeof RoleProfileSummaryV25Schema>;
export type UpdateProfileInput = z.infer<typeof UpdateProfileInputSchema>;
export type ResolveProfileDefaultInput = z.infer<typeof ResolveProfileDefaultInputSchema>;
