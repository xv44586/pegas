import { z } from 'zod';

export const TaskLivenessHealthSchema = z.enum(['healthy', 'quiet', 'stalled']);
export type TaskLivenessHealth = z.infer<typeof TaskLivenessHealthSchema>;

export const WatchdogReportModeSchema = z.enum(['silent', 'ambient_update', 'escalate_stalled']);
export type WatchdogReportMode = z.infer<typeof WatchdogReportModeSchema>;

export const DecisionRiskLevelSchema = z.enum(['low', 'medium', 'high']);
export type DecisionRiskLevel = z.infer<typeof DecisionRiskLevelSchema>;

export const DecisionContextSchema = z.object({
  background: z.string(),
  decision: z.string(),
  impact: z.string(),
  riskLevel: DecisionRiskLevelSchema.default('medium'),
  recommendedOption: z.string().optional(),
  options: z.array(z.string()).default([]),
  rawDetail: z.string().optional(),
});
export type DecisionContext = z.infer<typeof DecisionContextSchema>;

export const TaskLivenessSnapshotSchema = z.object({
  taskId: z.string(),
  runId: z.string(),
  taskTitle: z.string().optional(),
  executorId: z.string().optional(),
  health: TaskLivenessHealthSchema,
  elapsedSec: z.number().nonnegative(),
  lastActivityAgoSec: z.number().nonnegative(),
  currentPhase: z.string(),
  tailPreview: z.string(),
  lastCheckedAt: z.string(),
  processAlive: z.boolean(),
  leaseExpired: z.boolean(),
  reportMode: WatchdogReportModeSchema,
  watchdogNote: z.string().optional(),
});
export type TaskLivenessSnapshot = z.infer<typeof TaskLivenessSnapshotSchema>;
