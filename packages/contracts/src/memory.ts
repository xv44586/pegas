import { z } from 'zod';

export const MemoryScopeSchema = z.enum(['user', 'project']);
export const MemoryTierSchema = z.enum(['pinned', 'archive']);
export const MemoryCategorySchema = z.enum(['preference', 'decision', 'fact', 'pitfall', 'rejected']);
export const MemorySourceTypeSchema = z.enum(['user_explicit', 'external_obs', 'model_inferred']);
export const MemoryStatusSchema = z.enum(['candidate', 'active', 'superseded', 'deleted']);

export const MemoryItemSchema = z.object({
  id: z.string().min(1),
  scope: MemoryScopeSchema,
  projectId: z.string().nullable(),
  tier: MemoryTierSchema,
  category: MemoryCategorySchema,
  sourceType: MemorySourceTypeSchema.default('model_inferred'),
  content: z.string().min(1),
  contentHash: z.string().default(''),
  keywords: z.string().default(''),
  sourceTaskId: z.string().nullable(),
  sourceEventIds: z.array(z.string()).default([]),
  supersededBy: z.string().nullable(),
  status: MemoryStatusSchema,
  lastRecalledAt: z.string().nullable(),
  deletedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MemoryItem = z.infer<typeof MemoryItemSchema>;
