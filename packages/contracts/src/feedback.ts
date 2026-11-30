import { z } from 'zod';

export const RunFeedbackRatingSchema = z.enum(['up', 'down']);
export type RunFeedbackRating = z.infer<typeof RunFeedbackRatingSchema>;

export const RunFeedbackReasonSchema = z.enum([
  'wrong_route',
  'missing_context',
  'wrong_tool',
  'missed_requirement',
  'over_edited',
]);
export type RunFeedbackReason = z.infer<typeof RunFeedbackReasonSchema>;

export const RunFeedbackSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().nullable().default(null),
  eventId: z.string().nullable().default(null),
  rating: RunFeedbackRatingSchema,
  reasons: z.array(RunFeedbackReasonSchema).default([]),
  note: z.string().default(''),
  executorId: z.string().nullable().default(null),
  workerProfile: z.string().nullable().default(null),
  routerTrace: z.record(z.unknown()).nullable().default(null),
  contextSnapshotPath: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RunFeedback = z.infer<typeof RunFeedbackSchema>;

export const SubmitRunFeedbackInputSchema = z.object({
  rating: RunFeedbackRatingSchema,
  reasons: z.array(RunFeedbackReasonSchema).max(5).optional().default([]),
  note: z.string().max(1000).optional().default(''),
  taskId: z.string().nullable().optional(),
  eventId: z.string().nullable().optional(),
});
export type SubmitRunFeedbackInput = z.infer<typeof SubmitRunFeedbackInputSchema>;

export const RunFeedbackSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  upCount: z.number().int().nonnegative(),
  downCount: z.number().int().nonnegative(),
  reasonCounts: z.record(z.number().int().nonnegative()),
});
export type RunFeedbackSummary = z.infer<typeof RunFeedbackSummarySchema>;
