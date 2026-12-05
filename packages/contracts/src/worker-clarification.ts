import { z } from 'zod';

export const WorkerQuestionSchema = z.object({
  question: z.string().trim().min(1).max(600),
  reason: z.string().trim().min(1).max(600),
}).strict();

export const WorkerClarificationSchema = z.object({
  reason: z.string(),
  originEventId: z.string().nullable(),
  projectId: z.string().nullable(),
  workspaceDigest: z.string(),
  resolution: z.object({
    account: z.string(),
    fingerprint: z.string(),
    answerEventId: z.string(),
    resumedRunId: z.string(),
  }).optional(),
}).strict();

export const WorkerClarificationAnswerSchema = z.object({
  text: z.string().trim().min(1).max(6000),
  clientMessageId: z.string().regex(/^[A-Za-z0-9:_-]{1,160}$/),
  attachments: z.array(z.object({ id: z.string().regex(/^att-[a-f0-9]{8}$/) }).strip()).max(12).default([]),
  sourceChannel: z.enum(['web', 'telegram']).optional(),
  telegramChatId: z.string().optional(),
  replyToExternalMessageId: z.string().max(100).optional(),
  telegramNoticeReceipt: z.string().max(64).optional(),
}).strict();

export type WorkerQuestion = z.infer<typeof WorkerQuestionSchema>;
