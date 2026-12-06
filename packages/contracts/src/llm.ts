import { z } from 'zod';

export const ContextBreakdownSchema = z.object({
  systemPrompt: z.number().int().nonnegative().default(0),
  manualAndPinned: z.number().int().nonnegative().default(0),
  toolsAndMcp: z.number().int().nonnegative().default(0),
  projectInstructions: z.number().int().nonnegative().default(0),
  taskAndHistory: z.number().int().nonnegative().default(0),
  toolResults: z.number().int().nonnegative().default(0),
  // Backward-compatible legacy breakdown slots
  userPreferences: z.number().int().nonnegative().default(0),
  projectSummary: z.number().int().nonnegative().default(0),
  taskBrief: z.number().int().nonnegative().default(0),
  upstreamDeliveries: z.number().int().nonnegative().default(0),
  total: z.number().int().nonnegative(),
  windowSize: z.number().int().positive().default(128_000),
  compactAtTokens: z.number().int().positive().default(108_800),
  cacheHitRatio: z.number().min(0).max(1).default(0),
  source: z.enum(['counted', 'estimated']).default('estimated'),
});
export type ContextBreakdown = z.infer<typeof ContextBreakdownSchema>;
