import { z } from 'zod';
import { AutomationDispatchModeSchema } from './v25.js';

export const DeskTriggerModeSchema = z.enum(['poll', 'fs_watch']);
export const DeskApprovalPolicySchema = z.enum(['deny_on_prompt', 'ask_human']);
export const DeskStatusSchema = z.enum([
  'idle',
  'running',
  'in_progress',
  'completed',
  'skipped',
  'failed',
  'interrupted',
]);

export const DeskConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  dir_path: z.string().min(1),
  role_id: z.string().default('general'),
  rules_filename: z.string().default('DESK.md'),
  output_dirname: z.string().default('_out'),
  trigger_mode: DeskTriggerModeSchema.default('poll'),
  interval_min: z.number().int().min(1).max(1440).default(31),
  debounce_ms: z.number().int().min(1000).max(60000).default(4000),
  approval_policy: DeskApprovalPolicySchema.default('deny_on_prompt'),
  dispatch_mode: AutomationDispatchModeSchema.default('observe'),
  enabled: z.number().int().min(0).max(1).default(0),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

export const CreateDeskInputSchema = z.object({
  name: z.string().min(1),
  dir_path: z.string().min(1),
  role_id: z.string().min(1).default('general'),
  rules_filename: z.string().min(1).default('DESK.md'),
  output_dirname: z.string().min(1).default('_out'),
  trigger_mode: DeskTriggerModeSchema.default('poll'),
  interval_min: z.number().int().min(1).max(1440).default(31),
  debounce_ms: z.number().int().min(1000).max(60000).default(4000),
  approval_policy: DeskApprovalPolicySchema.default('deny_on_prompt'),
  dispatch_mode: AutomationDispatchModeSchema.default('observe'),
  enabled: z.boolean().default(true),
});

export const UpdateDeskInputSchema = CreateDeskInputSchema.partial();

export const DeskSnapshotSchema = z.object({
  desk_id: z.string().min(1),
  subdir: z.string(),
  rule_hash: z.string(),
  rule_snapshot: z.string(),
  files_hash: z.string(),
  files_manifest_json: z.string(),
  status: DeskStatusSchema,
  progress: z.string().nullable().optional(),
  last_note: z.string().nullable().optional(),
  last_run_id: z.string().nullable().optional(),
  last_checked_at: z.number().int(),
  updated_at: z.number().int(),
});

export const DeskDiffSchema = z.object({
  added: z.array(z.string()),
  modified: z.array(z.string()),
  removed: z.array(z.string()),
});

export const DeskReportStatusInputSchema = z.object({
  status: z.enum(['in_progress', 'completed', 'skipped', 'failed']),
  progress: z.string().optional(),
  note: z.string().min(1),
});

export type DeskTriggerMode = z.infer<typeof DeskTriggerModeSchema>;
export type DeskApprovalPolicy = z.infer<typeof DeskApprovalPolicySchema>;
export type DeskStatus = z.infer<typeof DeskStatusSchema>;
export type DeskConfig = z.infer<typeof DeskConfigSchema>;
export type CreateDeskInput = z.input<typeof CreateDeskInputSchema>;
export type UpdateDeskInput = z.input<typeof UpdateDeskInputSchema>;
export type DeskSnapshot = z.infer<typeof DeskSnapshotSchema>;
export type DeskDiff = z.infer<typeof DeskDiffSchema>;
export type DeskReportStatusInput = z.infer<typeof DeskReportStatusInputSchema>;
