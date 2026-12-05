import { z } from 'zod';

export const IsoDateTimeSchema = z.string().min(1);

export const InboxSourceChannelSchema = z.enum(['web', 'telegram', 'scheduler', 'webhook', 'internal']);
export const InboxEventTypeSchema = z.enum([
  'user_message',
  'approval_reply',
  'timer_fired',
  'webhook_event',
  'system_event',
]);
export const InboxEventStatusSchema = z.enum(['pending', 'processing', 'done', 'failed', 'dead_letter']);

export const InboxAttachmentRefSchema = z.object({
  id: z.string(),
  path: z.string(),
  mimeType: z.string(),
  originalName: z.string(),
});

export const InboxPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user_message'),
    text: z.string(),
    mode: z.enum(['auto', 'chat', 'task']).default('auto'),
    attachments: z.array(InboxAttachmentRefSchema).default([]),
  }),
  z.object({
    kind: z.literal('approval_reply'),
    approvalId: z.string(),
    decision: z.enum(['approved', 'rejected']),
    note: z.string().nullable().default(null),
  }),
  z.object({
    kind: z.literal('timer_fired'),
    scheduleId: z.string(),
    timerKind: z.enum(['schedule', 'follow_up']),
    prompt: z.string(),
    scheduledFor: IsoDateTimeSchema,
    projectId: z.string().nullable().optional(),
  }),
  z.object({
    kind: z.literal('system_event'),
    summary: z.string(),
    detail: z.record(z.unknown()).default({}),
  }),
]);

export const EventInboxRecordSchema = z.object({
  id: z.string(),
  sourceChannel: InboxSourceChannelSchema,
  eventType: InboxEventTypeSchema,
  dedupeKey: z.string().nullable(),
  batchKey: z.string(),
  taskId: z.string().nullable(),
  payload: InboxPayloadSchema,
  status: InboxEventStatusSchema,
  batchId: z.string().nullable(),
  availableAt: IsoDateTimeSchema,
  leaseOwner: z.string().nullable(),
  leaseExpiresAt: IsoDateTimeSchema.nullable(),
  attemptCount: z.number().int().min(0),
  maxAttempts: z.number().int().min(1),
  lastError: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
  processedAt: IsoDateTimeSchema.nullable(),
});

export const OutboxTargetChannelSchema = z.enum(['web', 'telegram', 'all']);
export const OutboxPrioritySchema = z.enum(['urgent', 'normal', 'digest', 'silent']);
export const OutboxMessageKindSchema = z.enum([
  'assistant_reply',
  'delivery_card',
  'approval_request',
  'clarification_question',
  'followup_nudge',
  'briefing_digest',
  'system_alert',
]);
export const OutboxStatusSchema = z.enum([
  'pending',
  'deferred_dnd',
  'sending',
  'sent',
  'suppressed',
  'failed',
  'dead_letter',
]);
export const OutboxSuppressReasonSchema = z.enum([
  'read_on_other_channel',
  'silent_run',
  'rate_limited',
  'merged_into_digest',
  'task_cancelled',
]);

export const OutboxInlineActionSchema = z.object({
  label: z.string(),
  actionId: z.string(),
  style: z.enum(['primary', 'secondary', 'danger']).default('secondary'),
});

export const OutboxPayloadSchema = z.object({
  title: z.string().optional(),
  markdown: z.string(),
  actions: z.array(OutboxInlineActionSchema).max(4).default([]),
  reminderTelegramAccount: z.string().optional(),
});

export const EnqueueOutboxMessageInputSchema = z.object({
  targetChannel: OutboxTargetChannelSchema.default('all'),
  priority: OutboxPrioritySchema.default('normal'),
  kind: OutboxMessageKindSchema,
  taskId: z.string().nullable().default(null),
  runId: z.string().nullable().default(null),
  timelineEventId: z.string().nullable().default(null),
  dedupeKey: z.string().nullable().default(null),
  summaryText: z.string(),
  payload: OutboxPayloadSchema,
  deliverAfter: IsoDateTimeSchema.optional(),
});

export const OutboxMessageRecordSchema = EnqueueOutboxMessageInputSchema.extend({
  id: z.string(),
  status: OutboxStatusSchema,
  suppressReason: OutboxSuppressReasonSchema.nullable(),
  deliverAfter: IsoDateTimeSchema,
  attemptCount: z.number().int().min(0),
  maxAttempts: z.number().int().min(1),
  externalMessageId: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
  sentAt: IsoDateTimeSchema.nullable(),
  readAt: IsoDateTimeSchema.nullable().optional(),
  archivedAt: IsoDateTimeSchema.nullable().optional(),
});

export const InboxStateActionSchema = z.enum(['read', 'unread', 'archive', 'unarchive', 'read_all']);
export type InboxStateAction = z.infer<typeof InboxStateActionSchema>;

export const RunOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('emit_outbox'),
    messages: z.array(EnqueueOutboxMessageInputSchema).min(1),
  }),
  z.object({
    kind: z.literal('silent'),
    reason: z.string(),
  }),
  z.object({
    kind: z.literal('park_for_approval'),
    approvalId: z.string(),
    progressPath: z.string(),
    outboxNotice: EnqueueOutboxMessageInputSchema,
  }),
]);

export const PastMessageDigestSchema = z.object({
  id: z.string(),
  kind: OutboxMessageKindSchema,
  taskId: z.string().nullable(),
  summaryText: z.string(),
  sentAt: IsoDateTimeSchema,
});

export const TimerKindSchema = z.enum(['schedule', 'follow_up']);
export const TimerCreatorSchema = z.enum(['user', 'agent', 'system']);

export const ScheduleFollowUpToolInputSchema = z.object({
  taskId: z.string().nullable().default(null),
  delaySeconds: z.number().int().min(10).max(7 * 86400),
  prompt: z.string().min(1),
  priority: OutboxPrioritySchema.default('normal'),
});

const reminderContents = { text: z.string().trim().min(1).max(360), channel: z.enum(['inbox', 'telegram']).default('inbox') };
export const WorkerFollowUpProposalSchema = z.object({
  prompt: z.string().trim().min(1).max(360),
  delaySeconds: z.number().int().min(10).max(7 * 86_400),
}).strict();
export type WorkerFollowUpProposal = z.infer<typeof WorkerFollowUpProposalSchema>;
const absoluteReminder = z.object({ ...reminderContents, at: z.string().datetime({ offset: true }) }).strict();
export const ReminderProposalSchema = z.union([
  absoluteReminder, z.object({ ...reminderContents, delaySeconds: z.number().int().min(1).max(7 * 86_400) }).strict(),
]);
const reminderRecipient = z.object({ account: z.string().regex(/^[a-f0-9]{64}$/), ownerId: z.string().regex(/^[1-9][0-9]*$/) }).strict();
export const ReminderDraftSchema = z.discriminatedUnion('channel', [
  absoluteReminder.extend({ channel: z.literal('inbox'), recipient: reminderRecipient.optional() }),
  absoluteReminder.extend({ channel: z.literal('telegram'), recipient: reminderRecipient }),
  absoluteReminder.extend({ channel: z.literal('task'), recipient: reminderRecipient.optional() }),
]);
export const ReminderApprovalPrefix = 'reminder:';
export const ReminderScheduleKind = 'reminder_notification';
export type ReminderProposal = z.infer<typeof ReminderProposalSchema>;

export type InboxSourceChannel = z.infer<typeof InboxSourceChannelSchema>;
export type InboxEventType = z.infer<typeof InboxEventTypeSchema>;
export type InboxPayload = z.infer<typeof InboxPayloadSchema>;
export type EventInboxRecord = z.infer<typeof EventInboxRecordSchema>;
export type OutboxTargetChannel = z.infer<typeof OutboxTargetChannelSchema>;
export type OutboxPriority = z.infer<typeof OutboxPrioritySchema>;
export type OutboxMessageKind = z.infer<typeof OutboxMessageKindSchema>;
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;
export type OutboxMessageRecord = z.infer<typeof OutboxMessageRecordSchema>;
export type EnqueueOutboxMessageInput = z.infer<typeof EnqueueOutboxMessageInputSchema>;
export type RunOutcome = z.infer<typeof RunOutcomeSchema>;
export type PastMessageDigest = z.infer<typeof PastMessageDigestSchema>;
export type TimerKind = z.infer<typeof TimerKindSchema>;
export type ScheduleFollowUpToolInput = z.infer<typeof ScheduleFollowUpToolInputSchema>;
