import { z } from 'zod';

export const BudgetProgressSchema = z.object({
  completed: z.array(z.string().trim().min(1).max(600)).max(12),
  remaining: z.array(z.string().trim().min(1).max(600)).max(12),
});
export type BudgetProgress = z.infer<typeof BudgetProgressSchema>;

export const BudgetPauseSchema = z.object({
  steps: z.number().int().positive(),
  limit: z.number().int().positive(),
  progress: BudgetProgressSchema,
  workerReported: z.boolean(),
});
export type BudgetPause = z.infer<typeof BudgetPauseSchema>;

export const BudgetDecisionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('accept_partial') }),
  z.object({ action: z.literal('narrow_scope'), scope: z.string().trim().min(1).max(2000) }),
  z.object({ action: z.literal('extend'), steps: z.number().int().min(1).max(100) }),
]);
export type BudgetDecision = z.infer<typeof BudgetDecisionSchema>;
