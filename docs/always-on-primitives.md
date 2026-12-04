# **Pegas v2.3 Always-On 原语架构增补设计**

> 本文保留 Always-On 原语的历史设计，包括计划中的凭证代理与通道治理。2.8.0 的真实运行边界见[总体架构](architecture.md)与[对应 Feature Map](feature-map.md)。当前迁移以 [003 及后续增量](../server/src/storage/migrations/)为准。


**适用基线**：直接对接 [PEGAS-V2-ARCHITECTURE (v2.2 2026-11-29).md](https://docs.google.com/document/d/1_cZ9qkbkYmPnTWjUHIn2qxxYsCAwkgF5OwEca9RXkxY/edit?usp=drivesdk&ouid=100949043288403327152)  
**设计参考**：对照 Anthropic 官方指南 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)（William Hu，2026 年 11 月 13 日）的 5 大常驻原语  
工程红线：单进程、单用户、SQLite WAL 单一事实源、无向量库、无后台静默蒸馏、单文件 ≤ 500 行、前后端共享 packages/contracts Zod 契约、核心层零具体执行器泄漏。

# **1\. 对照 Anthropic 5 大原语的架构缺口分析**

| Anthropic 博客原语 | Pegas v2 (v2.2) 现状 | 缺失 / 薄弱环节 | 补齐优先级 |
| :---- | :---- | :---- | :---- |
| **1\. Event Inbox**（统一事件收件箱） | Web / Telegram / Scheduler 各自直连 Pure Router 或 TaskService；Telegram 有游标去重 | 缺统一的持久化入站事件队列、多消息短窗口防抖合批（Batching），以及 Webhook 快速 ACK 边界 | P0 |
| **2\. Timers**（定时与自我唤醒） | 已有 `schedules` 表、`scheduler/` 与 `schedule_reminder`（偏用户设定的 Todo/简报） | 缺 Agent 自主设定的 `follow_up`（一次性跟进截止时间）；定时触发未统一收口进 Inbox | P1 |
| **3\. Memory**（跨 Run 连续性） | v2.2 最强项：`manual.md` \+ `pinned.md`、FTS5 原文检索、Frozen Snapshot、Tombstone | 缺"已告知记录（Past Messages）"防重复播报，以及执行器无关的 `progress.md` 断点进度文件 | P1 |
| **4\. Permissions**（无人值守权限） | 已有 Keychain、环境变量清洗、`sandbox-exec/bwrap`、9 类审批卡与 `PrivacyMasker` | 缺进程外凭证注入代理（Credential Proxy）、Auto Mode 中间档风控，以及审批时强制释放 Worker 槽位的硬规范 | P0 |
| **5\. Outbox**（持久化发件箱） | 已有 SSE 实时推前端、Telegram 富交付与免打扰时段 | 缺持久化 `outbox_messages` \+ Dispatcher（失败重试、免打扰汇总、跨端已读抑制）与 `silent` 静默结束一等公民语义 | P0 |

## **明确保留的有意识取舍（不补齐）**

* **不做后台静默 Dreaming**：[Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) 提到可选加入后台 Dreaming 自动回看会话并改写记忆。Pegas v2 继续坚持"不做后台静默记忆蒸馏"红线，用"每日简报整理卡 \+ 人工确认"替代，保证单人场景透明可控。

# **2\. 关键运行时约定（编码前对齐）**

1. **所有唤醒统一进 `event_inbox`**：Web 消息、Telegram 消息、审批回复、Scheduler 触发的 `timer_fired` 与未来 Webhook 均先落库 `event_inbox`（带 `dedupe_key` 去重），再由单活跃消费者按 `batch_key` 与 `available_at` 合批消费。  
2. **Scheduler 单事务原子推进**。读到期计划、按发生键写 `event_inbox` 或简报 `outbox_messages`、保存下次时间或关闭一次性计划在同一事务完成。提交后唤醒消费。当前存储用 `cron_or_run_at`、`next_run_at`、`last_run_at` 和 `enabled`。可选 `payload_json.timezone` 接受 IANA 时区，默认 UTC。错过多个周期合并为一次，下一次从当前时间之后计算。消费时按发生键持久化一个任务和 queued Run，来源 Task 作为上游。queued 可恢复，已认领的运行中断时标为失败。
3. **Run 的三种合法结局（`RunOutcomeSchema`）**：每次 Run 必须显式收口为 `emit_outbox`（写发件箱）、`silent`（定时巡检无变化时静默退场，不向用户灌水）或 `park_for_approval`（落盘断点、立刻结束进程并释放并发 Worker 槽位，等用户回复经 `event_inbox` 回来再续跑）。  
4. **Past Messages 防重复播报**：后台定时或 `follow_up` 唤醒的 Run 启动时，从 `outbox_messages` 拉取最近 `status = 'sent'` 的 `summary_text` 摘要注入上下文，防止重复提醒已经告知过用户的内容。  
5. **跨执行器断点进度文件**：长任务在 `~/.pegas/artifacts/<task-id>/progress.md` 维护结构化进度（已完成项 / 剩余项 / 关键决策），崩溃恢复或从 `claude_code` 降级到 `builtin` 时不依赖不透明的 `executorSessionRef`。  
6. **后续 P0/P1 安全演进方向**：外部第三方 API 调用在 Local Bridge / MCP Hub 出口挂载本地 Credential Proxy（子进程不持真实 Token）；无人值守场景在 9 类人工审批前增加轻量 Auto Mode 预审层，拦截危险操作并退回原因让 Agent 换安全方案。

# **3\. SQLite WAL 迁移脚本（`server/src/storage/migrations/002_always_on_primitives.sql`）**

```
-- =============================================================================
-- Pegas v2.3 Always-On Primitives Migration (SQLite WAL)
-- 作用：补齐 Event Inbox（入站事件队列与合批）、Outbox（持久化发件箱与防打扰节流）
--       以及增强版 Schedules（统一周期 Schedule 与 Agent 自主 Follow-up 定时器）。
-- 约束：单进程、WAL 模式、全 UTC ISO-8601 时间戳、零外部队列依赖。
-- =============================================================================

PRAGMA foreign_keys = ON;

-- -----------------------------------------------------------------------------
-- 1. event_inbox：所有入站事件的单一事实源（Web / Telegram / Timer / Webhook）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS event_inbox (
  id                TEXT PRIMARY KEY,
  source_channel    TEXT NOT NULL CHECK (
                      source_channel IN ('web', 'telegram', 'scheduler', 'webhook', 'internal')
                    ),
  event_type        TEXT NOT NULL CHECK (
                      event_type IN (
                        'user_message',
                        'approval_reply',
                        'timer_fired',
                        'webhook_event',
                        'system_event'
                      )
                    ),
  -- 来源幂等键：防 Telegram 重放、Webhook 重试或定时重复投递（允许为 NULL）
  dedupe_key        TEXT UNIQUE,
  -- 合批键：例如 'telegram:main' 或 'web:task:<id>'，用于合并短窗口内连发消息
  batch_key         TEXT NOT NULL,
  -- Stage 0 已知目标任务时直填（如 Telegram Reply 或 Web 任务详情页发消息）
  task_id           TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  -- 符合 packages/contracts/src/always-on.ts InboxPayloadSchema 的 JSON 载荷
  payload_json      TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (
                      status IN ('pending', 'processing', 'done', 'failed', 'dead_letter')
                    ),
  -- 同一次 Router/Worker 消费批次的分组 ID（便于审计与回放）
  batch_id          TEXT,
  -- 可消费时间：用于短窗口防抖合批（如 Telegram +1500ms）及失败退避重试
  available_at      TEXT NOT NULL,
  -- 单消费者租约：崩溃重启后超期自动回收到 pending
  lease_owner       TEXT,
  lease_expires_at  TEXT,
  attempt_count     INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts      INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  last_error        TEXT,
  created_at        TEXT NOT NULL,
  processed_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_event_inbox_poll
  ON event_inbox (status, available_at, created_at)
  WHERE status IN ('pending', 'failed');

CREATE INDEX IF NOT EXISTS idx_event_inbox_batch_key
  ON event_inbox (batch_key, status, created_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_event_inbox_lease
  ON event_inbox (lease_expires_at)
  WHERE status = 'processing';

-- -----------------------------------------------------------------------------
-- 2. outbox_messages：持久化发件箱（重试、免打扰节流、静默记录与跨端防重）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS outbox_messages (
  id                   TEXT PRIMARY KEY,
  target_channel       TEXT NOT NULL CHECK (
                         target_channel IN ('web', 'telegram', 'all')
                       ),
  priority             TEXT NOT NULL DEFAULT 'normal' CHECK (
                         priority IN ('urgent', 'normal', 'digest', 'silent')
                       ),
  kind                 TEXT NOT NULL CHECK (
                         kind IN (
                           'assistant_reply',
                           'delivery_card',
                           'approval_request',
                           'clarification_question',
                           'followup_nudge',
                           'briefing_digest',
                           'system_alert'
                         )
                       ),
  task_id              TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  run_id               TEXT REFERENCES runs(id) ON DELETE SET NULL,
  timeline_event_id    TEXT REFERENCES timeline_events(id) ON DELETE SET NULL,
  dedupe_key           TEXT UNIQUE,
  summary_text         TEXT NOT NULL,
  payload_json         TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (
                         status IN (
                           'pending',
                           'deferred_dnd',
                           'sending',
                           'sent',
                           'suppressed',
                           'failed',
                           'dead_letter'
                         )
                       ),
  suppress_reason      TEXT CHECK (
                         suppress_reason IS NULL OR suppress_reason IN (
                           'read_on_other_channel',
                           'silent_run',
                           'rate_limited',
                           'merged_into_digest',
                           'task_cancelled'
                         )
                       ),
  deliver_after        TEXT NOT NULL,
  attempt_count        INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts         INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  external_message_id  TEXT,
  last_error           TEXT,
  created_at           TEXT NOT NULL,
  sent_at              TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_dispatch
  ON outbox_messages (status, deliver_after, priority, created_at)
  WHERE status IN ('pending', 'deferred_dnd', 'failed');

CREATE INDEX IF NOT EXISTS idx_outbox_past_messages
  ON outbox_messages (sent_at DESC, task_id)
  WHERE status = 'sent';

CREATE INDEX IF NOT EXISTS idx_outbox_timeline_event
  ON outbox_messages (timeline_event_id, status)
  WHERE timeline_event_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 3. schedules（增强版）：统一周期 Schedule 与 Agent 自主 Follow-up 定时器
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schedules (
  id                   TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL CHECK (kind IN ('schedule', 'follow_up')),
  created_by           TEXT NOT NULL DEFAULT 'user' CHECK (
                         created_by IN ('user', 'agent', 'system')
                       ),
  title                TEXT NOT NULL,
  prompt_or_action     TEXT NOT NULL,
  project_id           TEXT REFERENCES projects(id) ON DELETE SET NULL,
  task_id              TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  source_run_id        TEXT REFERENCES runs(id) ON DELETE SET NULL,
  cron_expr            TEXT,
  timezone             TEXT NOT NULL DEFAULT 'UTC',
  next_fire_at         TEXT NOT NULL,
  last_fired_at        TEXT,
  fire_count           INTEGER NOT NULL DEFAULT 0 CHECK (fire_count >= 0),
  max_fires            INTEGER CHECK (max_fires IS NULL OR max_fires >= 1),
  quiet_if_no_change   INTEGER NOT NULL DEFAULT 1 CHECK (quiet_if_no_change IN (0, 1)),
  status               TEXT NOT NULL DEFAULT 'active' CHECK (
                         status IN ('active', 'paused', 'completed', 'cancelled')
                       ),
  metadata_json        TEXT NOT NULL DEFAULT '{}',
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  CHECK (
    (kind = 'schedule' AND cron_expr IS NOT NULL)
    OR (kind = 'follow_up' AND max_fires IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_schedules_due
  ON schedules (status, next_fire_at)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_schedules_task_active
  ON schedules (task_id, kind, status)
  WHERE task_id IS NOT NULL AND status = 'active';
```

# **4\. TypeScript \+ Zod 契约（`packages/contracts/src/always-on.ts`）**

```
import { z } from 'zod';

export const IsoDateTimeSchema = z.string().datetime({ offset: true });

// 1. Event Inbox Contracts
export const InboxSourceChannelSchema = z.enum([
  'web', 'telegram', 'scheduler', 'webhook', 'internal',
]);

export const InboxEventTypeSchema = z.enum([
  'user_message', 'approval_reply', 'timer_fired', 'webhook_event', 'system_event',
]);

export const InboxEventStatusSchema = z.enum([
  'pending', 'processing', 'done', 'failed', 'dead_letter',
]);

export const InboxAttachmentRefSchema = z.object({
  path: z.string().min(1),
  mimeType: z.string().min(1),
  originalName: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().min(16),
});

export const InboxPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user_message'),
    text: z.string(),
    externalMessageId: z.string().min(1).optional(),
    replyToExternalMessageId: z.string().min(1).optional(),
    attachments: z.array(InboxAttachmentRefSchema).default([]),
  }),
  z.object({
    kind: z.literal('approval_reply'),
    approvalId: z.string().min(1),
    taskId: z.string().min(1),
    runId: z.string().min(1),
    decision: z.enum(['approved', 'rejected']),
    note: z.string().max(1000).optional(),
  }),
  z.object({
    kind: z.literal('timer_fired'),
    scheduleId: z.string().min(1),
    timerKind: z.enum(['schedule', 'follow_up']),
    title: z.string().min(1),
    promptOrAction: z.string().min(1),
    projectId: z.string().min(1).nullable(),
    taskId: z.string().min(1).nullable(),
    quietIfNoChange: z.boolean(),
    scheduledFor: IsoDateTimeSchema,
  }),
  z.object({
    kind: z.literal('webhook_event'),
    provider: z.string().min(1),
    eventName: z.string().min(1),
    deliveryId: z.string().min(1).optional(),
    summary: z.string().max(2000),
    rawRefPath: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('system_event'),
    code: z.enum(['run_crash_recovered', 'worktree_cleaned', 'budget_threshold']),
    message: z.string().min(1),
    relatedRunId: z.string().min(1).optional(),
  }),
]);

export const EventInboxRecordSchema = z.object({
  id: z.string().min(1),
  sourceChannel: InboxSourceChannelSchema,
  eventType: InboxEventTypeSchema,
  dedupeKey: z.string().min(1).nullable(),
  batchKey: z.string().min(1),
  taskId: z.string().min(1).nullable(),
  payload: InboxPayloadSchema,
  status: InboxEventStatusSchema,
  batchId: z.string().min(1).nullable(),
  availableAt: IsoDateTimeSchema,
  leaseOwner: z.string().min(1).nullable(),
  leaseExpiresAt: IsoDateTimeSchema.nullable(),
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  lastError: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
  processedAt: IsoDateTimeSchema.nullable(),
});

export const EnqueueInboxEventInputSchema = z.object({
  sourceChannel: InboxSourceChannelSchema,
  eventType: InboxEventTypeSchema,
  dedupeKey: z.string().min(1).optional(),
  batchKey: z.string().min(1),
  taskId: z.string().min(1).nullable().optional(),
  payload: InboxPayloadSchema,
  debounceMs: z.number().int().min(0).max(30_000).default(0),
  maxAttempts: z.number().int().min(1).max(10).default(3),
});

export const InboxBatchSchema = z.object({
  batchId: z.string().min(1),
  batchKey: z.string().min(1),
  events: z.array(EventInboxRecordSchema).min(1),
  claimedAt: IsoDateTimeSchema,
});

// 2. Outbox & Run Outcome Contracts
export const OutboxTargetChannelSchema = z.enum(['web', 'telegram', 'all']);
export const OutboxPrioritySchema = z.enum(['urgent', 'normal', 'digest', 'silent']);
export const OutboxMessageKindSchema = z.enum([
  'assistant_reply', 'delivery_card', 'approval_request',
  'clarification_question', 'followup_nudge', 'briefing_digest', 'system_alert',
]);
export const OutboxStatusSchema = z.enum([
  'pending', 'deferred_dnd', 'sending', 'sent', 'suppressed', 'failed', 'dead_letter',
]);
export const OutboxSuppressReasonSchema = z.enum([
  'read_on_other_channel', 'silent_run', 'rate_limited', 'merged_into_digest', 'task_cancelled',
]);

export const OutboxInlineActionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(40),
  actionType: z.enum(['approve', 'reject', 'reopen', 'open_web']),
  callbackData: z.string().min(1).max(64),
});

export const OutboxPayloadSchema = z.object({
  title: z.string().max(120).optional(),
  markdownBody: z.string().min(1),
  artifactIds: z.array(z.string().min(1)).default([]),
  actions: z.array(OutboxInlineActionSchema).max(4).default([]),
  mergedOutboxIds: z.array(z.string().min(1)).default([]),
});

export const OutboxMessageRecordSchema = z.object({
  id: z.string().min(1),
  targetChannel: OutboxTargetChannelSchema,
  priority: OutboxPrioritySchema,
  kind: OutboxMessageKindSchema,
  taskId: z.string().min(1).nullable(),
  runId: z.string().min(1).nullable(),
  timelineEventId: z.string().min(1).nullable(),
  dedupeKey: z.string().min(1).nullable(),
  summaryText: z.string().min(1).max(240),
  payload: OutboxPayloadSchema,
  status: OutboxStatusSchema,
  suppressReason: OutboxSuppressReasonSchema.nullable(),
  deliverAfter: IsoDateTimeSchema,
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  externalMessageId: z.string().min(1).nullable(),
  lastError: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
  sentAt: IsoDateTimeSchema.nullable(),
});

export const EnqueueOutboxMessageInputSchema = z.object({
  targetChannel: OutboxTargetChannelSchema.default('all'),
  priority: OutboxPrioritySchema.default('normal'),
  kind: OutboxMessageKindSchema,
  taskId: z.string().min(1).nullable().optional(),
  runId: z.string().min(1).nullable().optional(),
  timelineEventId: z.string().min(1).nullable().optional(),
  dedupeKey: z.string().min(1).optional(),
  summaryText: z.string().min(1).max(240),
  payload: OutboxPayloadSchema,
  deliverAfter: IsoDateTimeSchema.optional(),
});

export const RunOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('emit_outbox'),
    messages: z.array(EnqueueOutboxMessageInputSchema).min(1),
  }),
  z.object({
    kind: z.literal('silent'),
    reason: z.string().min(1).max(240),
  }),
  z.object({
    kind: z.literal('park_for_approval'),
    approvalId: z.string().min(1),
    checkpointRef: z.string().min(1),
    outboxNotice: EnqueueOutboxMessageInputSchema,
  }),
]);

export const PastMessageDigestSchema = z.object({
  outboxId: z.string().min(1),
  kind: OutboxMessageKindSchema,
  taskId: z.string().min(1).nullable(),
  summaryText: z.string().min(1),
  sentAt: IsoDateTimeSchema,
});

// 3. Enhanced Schedules & Follow-Up Contracts
export const TimerKindSchema = z.enum(['schedule', 'follow_up']);
export const TimerCreatorSchema = z.enum(['user', 'agent', 'system']);
export const TimerStatusSchema = z.enum(['active', 'paused', 'completed', 'cancelled']);

export const ScheduleMetadataSchema = z.object({
  cancelOnUserReply: z.boolean().default(true),
  notifyPriority: OutboxPrioritySchema.default('normal'),
  dedupeWindowMinutes: z.number().int().min(0).max(10_080).default(60),
  targetChannel: OutboxTargetChannelSchema.default('all'),
});

const ScheduleBaseSchema = z.object({
  id: z.string().min(1),
  kind: TimerKindSchema,
  createdBy: TimerCreatorSchema,
  title: z.string().min(1).max(120),
  promptOrAction: z.string().min(1).max(2000),
  projectId: z.string().min(1).nullable(),
  taskId: z.string().min(1).nullable(),
  sourceRunId: z.string().min(1).nullable(),
  cronExpr: z.string().min(5).nullable(),
  timezone: z.string().min(1).default('UTC'),
  nextFireAt: IsoDateTimeSchema,
  lastFiredAt: IsoDateTimeSchema.nullable(),
  fireCount: z.number().int().nonnegative(),
  maxFires: z.number().int().positive().nullable(),
  quietIfNoChange: z.boolean().default(true),
  status: TimerStatusSchema,
  metadata: ScheduleMetadataSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});

export const ScheduleRecordSchema = ScheduleBaseSchema.superRefine((val, ctx) => {
  if (val.kind === 'schedule' && !val.cronExpr) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['cronExpr'],
      message: 'Recurring schedule must specify a valid cronExpr.',
    });
  }
  if (val.kind === 'follow_up' && (val.maxFires === null || val.maxFires < 1)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['maxFires'],
      message: 'Follow-up timer must specify maxFires >= 1.',
    });
  }
});

export const ScheduleFollowUpToolInputSchema = z.object({
  title: z.string().min(1).max(120),
  promptOrAction: z.string().min(1).max(1000),
  delayMinutes: z.number().int().min(1).max(43_200),
  taskId: z.string().min(1).nullable().optional(),
  projectId: z.string().min(1).nullable().optional(),
  quietIfNoChange: z.boolean().default(true),
  cancelOnUserReply: z.boolean().default(true),
});

export const CreateRecurringScheduleInputSchema = z.object({
  title: z.string().min(1).max(120),
  promptOrAction: z.string().min(1).max(2000),
  cronExpr: z.string().min(5),
  timezone: z.string().min(1).default('UTC'),
  projectId: z.string().min(1).nullable().optional(),
  quietIfNoChange: z.boolean().default(true),
  metadata: ScheduleMetadataSchema.partial().optional(),
});

export type InboxSourceChannel = z.infer<typeof InboxSourceChannelSchema>;
export type InboxEventType = z.infer<typeof InboxEventTypeSchema>;
export type InboxEventStatus = z.infer<typeof InboxEventStatusSchema>;
export type InboxPayload = z.infer<typeof InboxPayloadSchema>;
export type EventInboxRecord = z.infer<typeof EventInboxRecordSchema>;
export type EnqueueInboxEventInput = z.infer<typeof EnqueueInboxEventInputSchema>;
export type InboxBatch = z.infer<typeof InboxBatchSchema>;
export type OutboxTargetChannel = z.infer<typeof OutboxTargetChannelSchema>;
export type OutboxPriority = z.infer<typeof OutboxPrioritySchema>;
export type OutboxMessageKind = z.infer<typeof OutboxMessageKindSchema>;
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;
export type OutboxSuppressReason = z.infer<typeof OutboxSuppressReasonSchema>;
export type OutboxPayload = z.infer<typeof OutboxPayloadSchema>;
export type OutboxMessageRecord = z.infer<typeof OutboxMessageRecordSchema>;
export type EnqueueOutboxMessageInput = z.infer<typeof EnqueueOutboxMessageInputSchema>;
export type RunOutcome = z.infer<typeof RunOutcomeSchema>;
export type PastMessageDigest = z.infer<typeof PastMessageDigestSchema>;
export type TimerKind = z.infer<typeof TimerKindSchema>;
export type TimerStatus = z.infer<typeof TimerStatusSchema>;
export type ScheduleMetadata = z.infer<typeof ScheduleMetadataSchema>;
export type ScheduleRecord = z.infer<typeof ScheduleRecordSchema>;
export type ScheduleFollowUpToolInput = z.infer<typeof ScheduleFollowUpToolInputSchema>;
export type CreateRecurringScheduleInput = z.infer<typeof CreateRecurringScheduleInputSchema>;
```

# **5\. 编码会话接入清单（给另一会话按单施工）**

1. 将第 3 节 SQL 保存为 `server/src/storage/migrations/002_always_on_primitives.sql` 并接入迁移器（若本地已有旧版 `schedules` 表，先做表重建迁移）。  
2. 将第 4 节 Zod 契约保存为 `packages/contracts/src/always-on.ts` 并在 `packages/contracts/src/index.ts` 导出。  
3. 在 `server/src/domain/` 新增单消费者 `InboxWorker`（支持 1.5s 防抖合批与崩溃租约回收）与 `OutboxDispatcher`（支持失败退避重试、免打扰汇总与 Web 已读抑制）。  
4. 在 `server/src/scheduler/` 实现单事务扫描 `schedules` → 写 `event_inbox` → 更新下次触发时间或完结 `follow_up`。  
5. 将审批挂起统一收敛为 `park_for_approval`（落盘断点、立刻释放 Worker 并发槽位），并在 `builtin` 工具集开放 `schedule_followup`。

# **6\. 本地 Credential Proxy 与主进程 Git 边界（`server/src/security/credential-proxy.ts`）**

目标：即使 Worker 子进程被 Prompt Injection 攻破，也无法拿到真实 API Key / OAuth Token，且无法将凭证发送到非白名单域名；同时不引入重型 HTTPS MITM 自签证书复杂度。

## **6.1 三条凭证隔离边界**

6. **通道 A：MCP Hub 托管（覆盖 \~80% 外部服务）**  
   GitHub、Linear、Notion 等外部 MCP Server 统一由主进程 MCP Hub 托管，真实凭证由主进程从 OS Keychain 注入给受信任 MCP。  
   Worker 仅通过一次性 `PEGAS_RUN_CAP_FILE` 连接本地 `/mcp/hub/:runId`，全程不接触上游密钥。  
7. **通道 B：具名反向代理（Named Reverse Proxy，覆盖脚本/`curl` 直连 API）**  
   主进程暴露本地端点 `http://127.0.0.1:<port>/cred-proxy/:connectionId/*`，不做通用 `HTTPS_PROXY` MITM 拆包。  
   `connections_and_capabilities` 中每条连接显式声明 `allowedHosts`（如 `['api.github.com']`）、允许的 HTTP 方法与注入方式（如 `Authorization: Bearer`）。  
   代理收到子进程请求后按顺序执行四步：① 校验 `runId` 所属 `Project.allowedConnectionIds` 是否授权该连接；② 强制拼接并锁死白名单上游 Host（防 SSRF 与把 Token 发往攻击者域名）；③ 从 OS Keychain 注入真实凭证并转发；④ 上游响应返回前再经纯正则 `PrivacyMasker` 扫描，防止报错或回显接口把真实密钥反射回子进程。  
8. **通道 C：Git 远程操作全权收口主进程（零子进程 Git 凭证）**  
   Worker 子进程在隔离的 `git worktree` 内仅做本地读写与 `git commit`，**完全不持有 `GH_TOKEN` / `SSH_AUTH_SOCK`，也不挂载 `GIT_ASKPASS`**。  
   所有 `git push`、`git rebase` 与 `git merge` 统一由主进程 `WorktreeManager` / `GitService` 执行：按 `repoPath` 串行持锁，直接读取 OS Keychain 凭证完成 `rebase → 重测 → 冲突调度 → push/merge`，既保证凭证绝对不进沙箱，又让主进程能统一协调多并行 Task 的分支冲突。

# **7\. 可配置权限策略与轻量 Auto Mode 无人值守风控（`server/src/security/auto-guard.ts`）**

参考 Anthropic [How we built Claude Code auto mode](https://www.anthropic.com/research/claude-code-auto-mode) 与 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) 的核心经验，将权限控制收口为“**可配置操作策略 \+ 四层判定流水线 \+ 事后简报兜底**”，兼顾夜间无人值守效率与安全边界。

## **7.1 四种可配置权限策略（`ActionPolicy`）**

在配置层（`config.json` / 项目级覆盖）为各类中高风险操作绑定策略，避免硬编码写死：

| 策略值 (`ActionPolicy`) | 行为说明 | 推荐默认绑定 |
| :---- | :---- | :---- |
| `auto_allow` | 直接静默放行 | 工作区内文件读写、只读查询工具 |
| `auto_allow_and_notify` | **隔离环境下自动放行，同时写入 `outbox_messages`（`priority = 'digest'`）与审计日志**，次日登录或在每日简报中集中告知用户 | `install_capability`（worktree / 受管 venv 内装包）、特性分支 `git_push`（可选） |
| `classifier` | 交由 L2 轻量风控分类器按用户意图实时审查 | `run_shell`、外部网络写请求、外部 MCP 写操作、跨目录操作 |
| `always_ask` | 强制 `park_for_approval` 挂起并释放 Worker 槽位，等待人工审批 | 保护分支 `git_merge` / `git_push`、`external_send`、`connect_account`、`budget_override`、`system_change` |

注：`hard_deny` 为不可覆盖的底层红线（读写 `~/.pegas/pegas.sqlite` / `~/.ssh` / Keychain、向保护分支 `force push`、`rm -rf ~`、明文外泄 `.env` 特征），任何配置均不可放行。

## **7.2 四层判定流水线**

9. **L0 硬规则与策略层（0 ms / 0 Token）**：先查 `hard_deny`（直接阻断），再查操作对应的 `ActionPolicy`（命中 `always_ask` 直接走 `park_for_approval`；命中 `auto_allow_and_notify` 放行并异步写入 `outbox_messages` 的 `digest` 队列）。  
10. **L1 隔离区快通（0 ms / 0 Token）**：只读工具及严格限定在当前 Task `worktreePath` / `targetPath` 内的文件编辑直接放行。  
11. **L2 轻量分类器预审（核心防劫持）**：  
    仅审查未命中 L0/L1 的外部副作用操作（Shell、网络、跨目录、外部 MCP 写入）。  
    **严格剥离 Agent 独白与工具返回值**：喂给分类器的输入**仅包含「Task 原始意图 \+ `manual.md` 硬规则 \+ 待审工具调用参数」**，绝不传入 Agent 推理文案与外部网页/日志结果，防止 Agent 游说分类器或网页 Prompt Injection 劫持审查（[How we built Claude Code auto mode](https://www.anthropic.com/research/claude-code-auto-mode)）。  
    复用 `models.yaml` 中的最便宜快模型，返回严格 Zod 三态：`allow` / `block_and_redirect` / `escalate_to_human`。命中 `block_and_redirect` 时将拦截理由退回 Worker 引导换安全方案，不直接杀任务。  
12. **L3 熔断与 Fail-Closed**：单次 Run **连续拦截 3 次**或**累计拦截 10 次**立即熔断，强制转 `park_for_approval` 释放槽位；分类器超时或不可用时严格 **Fail-Closed**，降级为 `park_for_approval` 绝不静默放行。  
13. **异构 Core 防双层审查**：`builtin` 执行器全量走 `auto-guard.ts`；若底层调起已自带 Auto Mode 的 `claude_code`，Pegas 仅在 MCP Hub、Credential Proxy、主进程 Git 边界与宿主机沙箱层做外围兜底。

## **7.3 安全与权限契约（`packages/contracts/src/security.ts`）**

```ts
import { z } from 'zod';

export const ActionPolicySchema = z.enum([
  'auto_allow',
  'auto_allow_and_notify',
  'classifier',
  'always_ask',
  'hard_deny',
]);

export const GuardedActionCategorySchema = z.enum([
  'install_capability',
  'git_push_feature',
  'git_push_protected',
  'git_merge',
  'external_send',
  'destructive_fs',
  'connect_account',
  'system_change',
  'shell_command',
  'mcp_write',
]);

export const PermissionPolicyConfigSchema = z.object({
  mode: z.enum(['auto', 'manual']).default('auto'),
  overrides: z.record(GuardedActionCategorySchema, ActionPolicySchema).default({
    install_capability: 'auto_allow_and_notify',
    git_push_feature: 'auto_allow_and_notify',
    git_push_protected: 'always_ask',
    git_merge: 'always_ask',
    external_send: 'always_ask',
    connect_account: 'always_ask',
    system_change: 'always_ask',
    shell_command: 'classifier',
    mcp_write: 'classifier',
    destructive_fs: 'classifier',
  }),
  maxConsecutiveBlocks: z.number().int().min(1).max(10).default(3),
  maxTotalBlocksPerRun: z.number().int().min(1).max(50).default(10),
  classifierModelSlot: z.string().min(1).default('fast'),
});

export const ClassifierVerdictSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('allow'),
    reason: z.string().max(240),
  }),
  z.object({
    decision: z.literal('block_and_redirect'),
    ruleName: z.string().min(1).max(80),
    reason: z.string().min(1).max(400),
    saferAlternative: z.string().max(400).optional(),
  }),
  z.object({
    decision: z.literal('escalate_to_human'),
    ruleName: z.string().min(1).max(80),
    reason: z.string().min(1).max(400),
  }),
]);

export const CredentialProxyRouteSchema = z.object({
  connectionId: z.string().min(1),
  allowedHosts: z.array(z.string().min(1)).min(1),
  allowedMethods: z.array(z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])).min(1),
  injectHeaderName: z.string().min(1).default('Authorization'),
  injectValuePrefix: z.string().default('Bearer '),
});

export type ActionPolicy = z.infer<typeof ActionPolicySchema>;
export type GuardedActionCategory = z.infer<typeof GuardedActionCategorySchema>;
export type PermissionPolicyConfig = z.infer<typeof PermissionPolicyConfigSchema>;
export type ClassifierVerdict = z.infer<typeof ClassifierVerdictSchema>;
export type CredentialProxyRoute = z.infer<typeof CredentialProxyRouteSchema>;
```

# **8\. 安全模块编码接入清单（接续第 5 节）**

14. 将第 7.3 节 Zod 契约保存为 `packages/contracts/src/security.ts` 并在 `index.ts` 导出；在 `config.json` 与 Project 配置中接入 `PermissionPolicyConfigSchema`。  
15. 在 `server/src/security/credential-proxy.ts` 实现具名反向代理 `/cred-proxy/:connectionId/*`（校验 `Project.allowedConnectionIds` \+ 锁死 `allowedHosts` \+ Keychain 注入 \+ 响应 `PrivacyMasker` 二次脱敏）。  
16. 在 `server/src/executor/worktree-manager.ts` 收口所有 `git push / rebase / merge` 为主进程串行操作，确保子进程彻底无 Git 凭证。  
17. 在 `server/src/security/auto-guard.ts` 实现 L0–L3 判定器：`auto_allow_and_notify` 自动写 `outbox_messages`（`priority = 'digest'`）留待次日简报汇报；L2 分类器严格剥离 Agent 独白与工具输出；连续 3 次 / 累计 10 次拦截或超时按 Fail-Closed 转 `park_for_approval`。