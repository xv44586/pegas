import { randomUUID } from 'node:crypto';
import type {
  EnqueueOutboxMessageInput,
  EventInboxRecord,
  InboxEventType,
  InboxPayload,
  InboxSourceChannel,
  OutboxMessageRecord,
  PastMessageDigest,
  ScheduleFollowUpToolInput,
} from '@pegas/contracts';
import type { TransactionManager } from '../db.js';

const OUTBOX_DELIVERABLE = "status IN ('pending', 'deferred_dnd', 'failed')";

export class AlwaysOnRepository {
  constructor(private readonly tx: TransactionManager) {}

  enqueueInbox(input: {
    sourceChannel: InboxSourceChannel;
    eventType: InboxEventType;
    batchKey: string;
    taskId?: string | null;
    dedupeKey?: string | null;
    payload: InboxPayload;
    debounceMs?: number;
    maxAttempts?: number;
    alreadyProcessed?: boolean;
  }): { id: string; inserted: boolean } {
    const id = `inb-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const availableAt = new Date(now + Math.max(0, input.debounceMs ?? 0)).toISOString();
    return this.tx.run(() => {
      const info = this.tx.db
        .prepare(
          `INSERT OR IGNORE INTO event_inbox (
            id, source_channel, event_type, dedupe_key, batch_key, task_id,
            payload_json, status, available_at, attempt_count, max_attempts, created_at, processed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        )
        .run(
          id,
          input.sourceChannel,
          input.eventType,
          input.dedupeKey ?? null,
          input.batchKey,
          input.taskId ?? null,
          JSON.stringify(input.payload),
          input.alreadyProcessed ? 'done' : 'pending',
          availableAt,
          input.maxAttempts ?? 3,
          createdAt,
          input.alreadyProcessed ? createdAt : null,
        );
      return { id, inserted: Number(info.changes) > 0 };
    });
  }

  claimInboxBatch(leaseOwner: string, leaseMs = 60_000, limit = 10): EventInboxRecord[] {
    const nowIso = new Date().toISOString();
    const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
    const batchId = `bat-${randomUUID().slice(0, 8)}`;

    return this.tx.run(() => {
      // Recover expired leases back to pending
      this.tx.db
        .prepare(
          `UPDATE event_inbox
           SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL
           WHERE status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
        )
        .run(nowIso);

      const first = this.tx.db
        .prepare(
          `SELECT batch_key FROM event_inbox
           WHERE status IN ('pending', 'failed') AND available_at <= ?
           ORDER BY created_at ASC LIMIT 1`,
        )
        .get(nowIso) as { batch_key?: string } | undefined;

      if (!first?.batch_key) return [];

      const rows = this.tx.db
        .prepare(
          `SELECT * FROM event_inbox
           WHERE batch_key = ? AND status IN ('pending', 'failed') AND available_at <= ?
           ORDER BY created_at ASC LIMIT ?`,
        )
        .all(first.batch_key, nowIso, limit) as Array<Record<string, unknown>>;

      if (rows.length === 0) return [];

      const updateStmt = this.tx.db.prepare(
        `UPDATE event_inbox
         SET status = 'processing', batch_id = ?, lease_owner = ?, lease_expires_at = ?, attempt_count = attempt_count + 1
         WHERE id = ?`,
      );
      for (const r of rows) {
        updateStmt.run(batchId, leaseOwner, leaseExpiresAt, String(r.id));
      }

      return rows.map((r) => ({
        id: String(r.id),
        sourceChannel: String(r.source_channel) as InboxSourceChannel,
        eventType: String(r.event_type) as InboxEventType,
        dedupeKey: r.dedupe_key ? String(r.dedupe_key) : null,
        batchKey: String(r.batch_key),
        taskId: r.task_id ? String(r.task_id) : null,
        payload: JSON.parse(String(r.payload_json)) as InboxPayload,
        status: 'processing',
        batchId,
        availableAt: String(r.available_at),
        leaseOwner,
        leaseExpiresAt,
        attemptCount: Number(r.attempt_count ?? 0) + 1,
        maxAttempts: Number(r.max_attempts ?? 3),
        lastError: r.last_error ? String(r.last_error) : null,
        createdAt: String(r.created_at),
        processedAt: null,
      }));
    });
  }

  ackInboxEvent(id: string): void {
    this.ackInboxBatch([id]);
  }

  ackInboxBatch(ids: string[]): void {
    if (ids.length === 0) return;
    const nowIso = new Date().toISOString();
    this.tx.run(() => {
      const stmt = this.tx.db.prepare(
        `UPDATE event_inbox SET status = 'done', lease_owner = NULL, lease_expires_at = NULL, processed_at = ? WHERE id = ?`,
      );
      for (const id of ids) stmt.run(nowIso, id);
    });
  }

  failInboxEvent(id: string, errorMessage: string, retryDelayMs = 5_000): void {
    const nextAvail = new Date(Date.now() + retryDelayMs).toISOString();
    this.tx.run(() => {
      const row = this.tx.db
        .prepare('SELECT attempt_count, max_attempts FROM event_inbox WHERE id = ?')
        .get(id) as { attempt_count?: number; max_attempts?: number } | undefined;
      const exhausted = Number(row?.attempt_count ?? 0) >= Number(row?.max_attempts ?? 3);
      this.tx.db
        .prepare(
          `UPDATE event_inbox
           SET status = ?, available_at = ?, lease_owner = NULL, lease_expires_at = NULL, last_error = ?
           WHERE id = ?`,
        )
        .run(exhausted ? 'dead_letter' : 'failed', nextAvail, errorMessage.slice(0, 500), id);
    });
  }

  enqueueOutbox(input: EnqueueOutboxMessageInput): { id: string; inserted: boolean } {
    const id = `out-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const status = input.priority === 'silent' ? 'suppressed' : 'pending';
    const suppressReason = input.priority === 'silent' ? 'silent_run' : null;
    return this.tx.run(() => {
      const info = this.tx.db
        .prepare(
          `INSERT OR IGNORE INTO outbox_messages (
            id, target_channel, priority, kind, task_id, run_id, timeline_event_id,
            dedupe_key, summary_text, payload_json, status, suppress_reason,
            deliver_after, attempt_count, max_attempts, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 5, ?)`,
        )
        .run(
          id,
          input.targetChannel,
          input.priority,
          input.kind,
          input.taskId ?? null,
          input.runId ?? null,
          input.timelineEventId ?? null,
          input.dedupeKey ?? null,
          input.summaryText,
          JSON.stringify(input.payload),
          status,
          suppressReason,
          input.deliverAfter ?? nowIso,
          nowIso,
        );
      return { id, inserted: Number(info.changes) > 0 };
    });
  }

  #mapOutboxRow(r: Record<string, unknown>): OutboxMessageRecord {
    return {
      id: String(r.id),
      targetChannel: String(r.target_channel) as OutboxMessageRecord['targetChannel'],
      priority: String(r.priority) as OutboxMessageRecord['priority'],
      kind: String(r.kind) as OutboxMessageRecord['kind'],
      taskId: r.task_id ? String(r.task_id) : null,
      runId: r.run_id ? String(r.run_id) : null,
      timelineEventId: r.timeline_event_id ? String(r.timeline_event_id) : null,
      dedupeKey: r.dedupe_key ? String(r.dedupe_key) : null,
      summaryText: String(r.summary_text),
      payload: JSON.parse(String(r.payload_json)) as OutboxMessageRecord['payload'],
      status: String(r.status) as OutboxMessageRecord['status'],
      suppressReason: r.suppress_reason ? (String(r.suppress_reason) as OutboxMessageRecord['suppressReason']) : null,
      deliverAfter: String(r.deliver_after),
      attemptCount: Number(r.attempt_count ?? 0),
      maxAttempts: Number(r.max_attempts ?? 5),
      externalMessageId: r.external_message_id ? String(r.external_message_id) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: String(r.created_at),
      sentAt: r.sent_at ? String(r.sent_at) : null,
      readAt: r.read_at ? String(r.read_at) : null,
      archivedAt: r.archived_at ? String(r.archived_at) : null,
    };
  }

  listPendingOutbox(limit = 20): OutboxMessageRecord[] {
    const nowIso = new Date().toISOString();
    const rows = this.tx.db
      .prepare(
        `SELECT * FROM outbox_messages
         WHERE ${OUTBOX_DELIVERABLE} AND deliver_after <= ?
         ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at ASC
         LIMIT ?`,
      )
      .all(nowIso, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.#mapOutboxRow(r));
  }

  listAllQueuedOutbox(limit = 50): OutboxMessageRecord[] {
    const rows = this.tx.db
      .prepare(
        `SELECT * FROM outbox_messages
         WHERE ${OUTBOX_DELIVERABLE}
         ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at ASC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.#mapOutboxRow(r));
  }

  listInboxOutbox(limit = 150): OutboxMessageRecord[] {
    const rows = this.tx.db
      .prepare(
        `SELECT * FROM outbox_messages
         WHERE status != 'suppressed'
         ORDER BY (archived_at IS NULL AND read_at IS NULL) DESC, created_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.#mapOutboxRow(r));
  }

  countUnreadOutbox(): number {
    const row = this.tx.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM outbox_messages
         WHERE status != 'suppressed' AND read_at IS NULL AND archived_at IS NULL`,
      )
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  updateOutboxReadState(
    action: 'read' | 'unread' | 'archive' | 'unarchive' | 'read_all',
    ids: string[] = [],
  ): number {
    const nowIso = new Date().toISOString();
    return this.tx.run(() => {
      if (action === 'read_all') {
        const info = this.tx.db
          .prepare(
            `UPDATE outbox_messages SET read_at = ?
             WHERE status != 'suppressed' AND read_at IS NULL AND archived_at IS NULL`,
          )
          .run(nowIso);
        return Number(info.changes);
      }
      const cleanIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
      if (cleanIds.length === 0) return 0;

      let totalChanges = 0;
      if (action === 'read') {
        const stmt = this.tx.db.prepare(
          `UPDATE outbox_messages SET read_at = ? WHERE id = ? AND read_at IS NULL`,
        );
        for (const id of cleanIds) totalChanges += Number(stmt.run(nowIso, id).changes);
        return totalChanges;
      }
      if (action === 'unread') {
        const stmt = this.tx.db.prepare(
          `UPDATE outbox_messages SET read_at = NULL, archived_at = NULL
           WHERE id = ? AND (read_at IS NOT NULL OR archived_at IS NOT NULL)`,
        );
        for (const id of cleanIds) totalChanges += Number(stmt.run(id).changes);
        return totalChanges;
      }
      if (action === 'archive') {
        const stmt = this.tx.db.prepare(
          `UPDATE outbox_messages SET archived_at = ?, read_at = COALESCE(read_at, ?)
           WHERE id = ? AND archived_at IS NULL`,
        );
        for (const id of cleanIds) totalChanges += Number(stmt.run(nowIso, nowIso, id).changes);
        return totalChanges;
      }
      const stmt = this.tx.db.prepare(
        `UPDATE outbox_messages SET archived_at = NULL, read_at = NULL
         WHERE id = ? AND (archived_at IS NOT NULL OR read_at IS NOT NULL)`,
      );
      for (const id of cleanIds) totalChanges += Number(stmt.run(id).changes);
      return totalChanges;
    });
  }

  isOutboxDeliverable(id: string): boolean {
    return Boolean(this.tx.db
      .prepare(`SELECT 1 FROM outbox_messages WHERE id = ? AND ${OUTBOX_DELIVERABLE} AND deliver_after <= ?`)
      .get(id, new Date().toISOString()));
  }

  markOutboxSent(id: string, externalMessageId: string | null = null): boolean {
    const info = this.tx.db
      .prepare(`UPDATE outbox_messages SET status = 'sent', external_message_id = ?, sent_at = ?
        WHERE id = ? AND ${OUTBOX_DELIVERABLE}`)
      .run(externalMessageId, new Date().toISOString(), id);
    return Number(info.changes) > 0;
  }

  failOutboxMessage(
    id: string,
    error: string,
    baseDelayMs = 2000,
  ): { status: 'pending' | 'dead_letter'; attemptCount: number } | null {
    return this.tx.run(() => {
      const row = this.tx.db
        .prepare(`SELECT attempt_count, max_attempts FROM outbox_messages WHERE id = ? AND ${OUTBOX_DELIVERABLE}`)
        .get(id) as { attempt_count?: number; max_attempts?: number } | undefined;
      if (!row) return null;
      const attemptCount = Number(row.attempt_count ?? 0) + 1;
      const maxAttempts = Number(row.max_attempts ?? 5);
      const truncatedError = error.slice(0, 500);
      if (attemptCount >= maxAttempts) {
        this.tx.db
          .prepare(
            `UPDATE outbox_messages
             SET status = 'dead_letter', attempt_count = ?, last_error = ?
             WHERE id = ?`,
          )
          .run(attemptCount, truncatedError, id);
        return { status: 'dead_letter' as const, attemptCount };
      }
      const delayMs = Math.min(Math.max(0, baseDelayMs) * 2 ** Math.min(attemptCount - 1, 16), 300_000);
      const deliverAfter = new Date(Date.now() + delayMs).toISOString();
      this.tx.db
        .prepare(
          `UPDATE outbox_messages
           SET status = 'pending', attempt_count = ?, deliver_after = ?, last_error = ?
           WHERE id = ?`,
        )
        .run(attemptCount, deliverAfter, truncatedError, id);
      return { status: 'pending' as const, attemptCount };
    });
  }

  cancelOutboxMessage(id: string): boolean {
    return this.tx.run(() => {
      const info = this.tx.db
        .prepare(
          `UPDATE outbox_messages SET status = 'suppressed', suppress_reason = 'task_cancelled'
           WHERE id = ? AND ${OUTBOX_DELIVERABLE}`,
        )
        .run(id);
      return Number(info.changes) > 0;
    });
  }

  suppressRunDecisionNotifications(runId: string): void {
    this.tx.db.prepare(`
      UPDATE outbox_messages SET status = 'suppressed', suppress_reason = 'task_cancelled'
      WHERE run_id = ? AND kind IN ('approval_request', 'clarification_question') AND status IN ('pending', 'deferred_dnd', 'failed')
    `).run(runId);
  }

  listPastMessageDigests(limit = 10, taskId?: string | null): PastMessageDigest[] {
    const rows = taskId
      ? (this.tx.db
          .prepare(
            `SELECT id, kind, task_id, summary_text, sent_at FROM outbox_messages
             WHERE status = 'sent' AND (task_id = ? OR task_id IS NULL)
             ORDER BY sent_at DESC LIMIT ?`,
          )
          .all(taskId, limit) as Array<Record<string, unknown>>)
      : (this.tx.db
          .prepare(
            `SELECT id, kind, task_id, summary_text, sent_at FROM outbox_messages
             WHERE status = 'sent' ORDER BY sent_at DESC LIMIT ?`,
          )
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind) as PastMessageDigest['kind'],
      taskId: r.task_id ? String(r.task_id) : null,
      summaryText: String(r.summary_text),
      sentAt: String(r.sent_at),
    }));
  }

  findTaskIdByExternalMessage(externalMessageId: string): string | null {
    return this.findTaskReplyByExternalMessage(externalMessageId)?.taskId ?? null;
  }

  findTaskReplyByExternalMessage(externalMessageId: string): { taskId: string; runId: string | null } | null {
    const row = this.tx.db.prepare(`
      SELECT task_id, run_id FROM outbox_messages
      WHERE external_message_id = ? AND target_channel IN ('telegram', 'all') AND task_id IS NOT NULL
      ORDER BY sent_at DESC LIMIT 1
    `).get(externalMessageId) as { task_id: string; run_id: string | null } | undefined;
    return row ? { taskId: row.task_id, runId: row.run_id } : null;
  }

  linkWorkerClarificationNotice(outboxId: string, externalId: string): void {
    this.tx.db.prepare("UPDATE outbox_messages SET external_message_id = ? WHERE id = ? AND kind = 'clarification_question'")
      .run(externalId, outboxId);
  }

  findWorkerClarificationNotification(externalMessageId: string): string | null {
    const row = this.tx.db.prepare(`SELECT timeline_event_id FROM outbox_messages
      WHERE external_message_id = ? AND kind = 'clarification_question' AND target_channel IN ('telegram', 'all')
        ORDER BY created_at DESC LIMIT 1`).get(externalMessageId) as { timeline_event_id: string | null } | undefined;
    return row?.timeline_event_id ?? null;
  }

  findApprovalNotification(externalMessageId: string): { taskId: string; runId: string; approvalId: string | null } | null {
    const row = this.tx.db.prepare(`SELECT task_id, run_id, dedupe_key FROM outbox_messages
      WHERE external_message_id = ? AND kind = 'approval_request' AND target_channel IN ('telegram', 'all')
        AND task_id IS NOT NULL AND run_id IS NOT NULL ORDER BY sent_at DESC LIMIT 1`)
      .get(externalMessageId) as { task_id: string; run_id: string; dedupe_key: string | null } | undefined;
    return row ? { taskId: row.task_id, runId: row.run_id, approvalId: row.dedupe_key?.startsWith('apr:') ? row.dedupe_key.slice(4) : null } : null;
  }

  recordSentExternalReply(taskId: string, externalMessageId: string, summaryText: string, runId: string | null = null): void {
    const nowIso = new Date().toISOString();
    const id = `out-${randomUUID().slice(0, 8)}`;
    this.tx.run(() => {
      this.tx.db.prepare(`
        INSERT OR IGNORE INTO outbox_messages (
          id, target_channel, priority, kind, task_id, run_id, timeline_event_id, dedupe_key,
          summary_text, payload_json, status, deliver_after, attempt_count, max_attempts,
          external_message_id, created_at, sent_at
        ) VALUES (?, 'telegram', 'normal', 'assistant_reply', ?, (SELECT id FROM runs WHERE id = ? AND task_id = ?),
          NULL, ?, ?, '{}', 'sent', ?, 1, 1, ?, ?, ?)
      `).run(id, taskId, runId, taskId, `tg-reply:${externalMessageId}`, summaryText.slice(0, 500), nowIso, externalMessageId, nowIso, nowIso);
    });
  }

  scheduleFollowUp(input: ScheduleFollowUpToolInput): { id: string; nextFireAt: string } {
    const id = `fup-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const nextFireAt = new Date(Date.now() + input.delaySeconds * 1000).toISOString();
    this.tx.run(() => {
      this.tx.db
        .prepare(
          `INSERT INTO schedules (
            id, project_id, kind, title, cron_or_run_at, payload_json,
            enabled, last_run_at, next_run_at, created_at, created_by, task_id, metadata_json, dispatch_mode
          ) VALUES (?, NULL, 'follow_up', ?, ?, ?, 1, NULL, ?, ?, 'agent', ?, ?, 'auto')`,
        )
        .run(
          id,
          `Follow-up: ${input.prompt.slice(0, 48)}`,
          nextFireAt,
          JSON.stringify({ prompt: input.prompt, priority: input.priority }),
          nextFireAt,
          nowIso,
          input.taskId ?? null,
          JSON.stringify({ priority: input.priority }),
        );
    });
    return { id, nextFireAt };
  }
}
