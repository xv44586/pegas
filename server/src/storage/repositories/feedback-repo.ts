import { randomUUID } from 'node:crypto';
import {
  RunFeedbackReasonSchema,
  type RunFeedback,
  type RunFeedbackRating,
  type RunFeedbackReason,
  type RunFeedbackSummary,
} from '@pegas/contracts';
import type { TransactionManager } from '../db.js';

export interface UpsertRunFeedbackInput {
  runId: string;
  rating: RunFeedbackRating;
  reasons?: RunFeedbackReason[];
  note?: string;
  taskId?: string | null;
  eventId?: string | null;
  executorId?: string | null;
  workerProfile?: string | null;
  routerTrace?: Record<string, unknown> | null;
  contextSnapshotPath?: string | null;
}

export interface ListRunFeedbackOptions {
  rating?: RunFeedbackRating;
  taskId?: string;
  limit?: number;
  sinceIso?: string;
}

export interface ListRunFeedbackResult {
  items: RunFeedback[];
  summary: RunFeedbackSummary;
}

export class FeedbackRepository {
  constructor(private readonly tx: TransactionManager) {}

  upsert(input: UpsertRunFeedbackInput): RunFeedback {
    const runId = input.runId.trim();
    if (!runId) {
      throw new Error('runId is required.');
    }

    return this.tx.run(() => {
      const now = new Date().toISOString();
      const existing = this.tx.db
        .prepare('SELECT * FROM run_feedback WHERE run_id = ?')
        .get(runId) as Record<string, unknown> | undefined;

      const id = existing ? String(existing.id) : `fb-${randomUUID().slice(0, 8)}`;
      const createdAt = existing ? String(existing.created_at) : now;

      const runRow = this.tx.db
        .prepare('SELECT task_id, executor_id, context_snapshot_path FROM runs WHERE id = ?')
        .get(runId) as { task_id: string | null; executor_id: string | null; context_snapshot_path: string | null } | undefined;

      const syntheticEventId = runId.startsWith('evt:') && runId.length > 4 ? runId.slice(4) : null;
      const explicitEventId = nonEmptyOrNull(input.eventId);
      const existingEventId = existing?.event_id ? String(existing.event_id) : null;
      const runTimelineEventId =
        !explicitEventId && !syntheticEventId && !existingEventId
          ? this.#findLatestEventIdForRun(runId)
          : null;
      const eventId = explicitEventId ?? syntheticEventId ?? existingEventId ?? runTimelineEventId;

      const eventTaskId =
        eventId && !nonEmptyOrNull(input.taskId) && !runRow?.task_id && !existing?.task_id
          ? this.#findTaskIdForEvent(eventId)
          : null;
      const taskId =
        nonEmptyOrNull(input.taskId) ??
        (runRow?.task_id ? String(runRow.task_id) : null) ??
        (existing?.task_id ? String(existing.task_id) : null) ??
        eventTaskId;

      const taskRow = taskId
        ? (this.tx.db
            .prepare('SELECT worker_profile, executor_id FROM tasks WHERE id = ?')
            .get(taskId) as { worker_profile: string | null; executor_id: string | null } | undefined)
        : undefined;

      const executorId =
        nonEmptyOrNull(input.executorId) ??
        (runRow?.executor_id ? String(runRow.executor_id) : null) ??
        (existing?.executor_id ? String(existing.executor_id) : null) ??
        (taskRow?.executor_id ? String(taskRow.executor_id) : null);

      const workerProfile =
        nonEmptyOrNull(input.workerProfile) ??
        (taskRow?.worker_profile ? String(taskRow.worker_profile) : null) ??
        (existing?.worker_profile ? String(existing.worker_profile) : null);

      const contextSnapshotPath =
        nonEmptyOrNull(input.contextSnapshotPath) ??
        (runRow?.context_snapshot_path ? String(runRow.context_snapshot_path) : null) ??
        (existing?.context_snapshot_path ? String(existing.context_snapshot_path) : null);

      const routerTrace =
        input.routerTrace ??
        parseJsonObject(existing?.router_trace_json) ??
        this.#findRouterTrace(eventId, taskId, runId);

      const existingReasons = parseReasons(existing?.reasons_json);
      let reasons: RunFeedbackReason[];
      if (input.rating === 'up') {
        reasons = input.reasons && input.reasons.length > 0 ? dedupeReasons(input.reasons) : [];
      } else {
        reasons = input.reasons !== undefined ? dedupeReasons(input.reasons) : existingReasons;
      }

      const note =
        input.note !== undefined
          ? input.note.trim()
          : existing
            ? String(existing.note ?? '')
            : '';

      this.tx.db
        .prepare(`
          INSERT INTO run_feedback (
            id, run_id, task_id, event_id, rating, reasons_json, note,
            executor_id, worker_profile, router_trace_json, context_snapshot_path,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id) DO UPDATE SET
            task_id = excluded.task_id,
            event_id = excluded.event_id,
            rating = excluded.rating,
            reasons_json = excluded.reasons_json,
            note = excluded.note,
            executor_id = excluded.executor_id,
            worker_profile = excluded.worker_profile,
            router_trace_json = excluded.router_trace_json,
            context_snapshot_path = excluded.context_snapshot_path,
            updated_at = excluded.updated_at
        `)
        .run(
          id,
          runId,
          taskId,
          eventId,
          input.rating,
          JSON.stringify(reasons),
          note,
          executorId,
          workerProfile,
          routerTrace ? JSON.stringify(routerTrace) : null,
          contextSnapshotPath,
          createdAt,
          now,
        );

      return {
        id,
        runId,
        taskId,
        eventId,
        rating: input.rating,
        reasons,
        note,
        executorId,
        workerProfile,
        routerTrace,
        contextSnapshotPath,
        createdAt,
        updatedAt: now,
      };
    });
  }

  getByRunId(runId: string): RunFeedback | null {
    const row = this.tx.db
      .prepare('SELECT * FROM run_feedback WHERE run_id = ?')
      .get(runId) as Record<string, unknown> | undefined;
    return row ? mapFeedback(row) : null;
  }

  listByTaskId(taskId: string): RunFeedback[] {
    const rows = this.tx.db
      .prepare('SELECT * FROM run_feedback WHERE task_id = ? ORDER BY updated_at DESC, created_at DESC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map(mapFeedback);
  }

  listByRunIds(runIds: string[]): RunFeedback[] {
    const unique = Array.from(new Set(runIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.tx.db
      .prepare(`SELECT * FROM run_feedback WHERE run_id IN (${placeholders}) ORDER BY updated_at DESC, created_at DESC`)
      .all(...unique) as Array<Record<string, unknown>>;
    return rows.map(mapFeedback);
  }

  list(opts: ListRunFeedbackOptions = {}): ListRunFeedbackResult {
    const scopeClauses: string[] = [];
    const scopeParams: Array<string | number> = [];

    if (opts.taskId) {
      scopeClauses.push('task_id = ?');
      scopeParams.push(opts.taskId);
    }
    if (opts.sinceIso) {
      scopeClauses.push('updated_at >= ?');
      scopeParams.push(opts.sinceIso);
    }

    const scopeWhere = scopeClauses.length > 0 ? `WHERE ${scopeClauses.join(' AND ')}` : '';
    const summaryRows = this.tx.db
      .prepare(`SELECT rating, reasons_json FROM run_feedback ${scopeWhere}`)
      .all(...scopeParams) as Array<{ rating: string; reasons_json: string }>;

    let upCount = 0;
    let downCount = 0;
    const reasonCounts: Record<string, number> = {};
    for (const row of summaryRows) {
      if (row.rating === 'up') upCount += 1;
      else if (row.rating === 'down') downCount += 1;
      for (const reason of parseReasons(row.reasons_json)) {
        reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
      }
    }

    const itemClauses = [...scopeClauses];
    const itemParams = [...scopeParams];
    if (opts.rating) {
      itemClauses.push('rating = ?');
      itemParams.push(opts.rating);
    }
    const itemWhere = itemClauses.length > 0 ? `WHERE ${itemClauses.join(' AND ')}` : '';
    const rawLimit = opts.limit ?? 50;
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50;

    const itemRows = this.tx.db
      .prepare(`SELECT * FROM run_feedback ${itemWhere} ORDER BY updated_at DESC, created_at DESC LIMIT ?`)
      .all(...itemParams, limit) as Array<Record<string, unknown>>;

    return {
      items: itemRows.map(mapFeedback),
      summary: {
        total: upCount + downCount,
        upCount,
        downCount,
        reasonCounts,
      },
    };
  }

  #findLatestEventIdForRun(runId: string): string | null {
    const row = this.tx.db
      .prepare('SELECT id FROM timeline_events WHERE run_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(runId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  #findTaskIdForEvent(eventId: string): string | null {
    const row = this.tx.db
      .prepare('SELECT task_id FROM timeline_events WHERE id = ?')
      .get(eventId) as { task_id: string | null } | undefined;
    return row?.task_id ?? null;
  }

  #findRouterTrace(eventId: string | null, taskId: string | null, runId: string): Record<string, unknown> | null {
    if (eventId) {
      const row = this.tx.db
        .prepare('SELECT metadata_json FROM timeline_events WHERE id = ?')
        .get(eventId) as { metadata_json: string } | undefined;
      const trace = extractRouterTrace(row?.metadata_json);
      if (trace) return trace;
    }

    if (!runId.startsWith('evt:')) {
      const runEvents = this.tx.db
        .prepare('SELECT metadata_json FROM timeline_events WHERE run_id = ? ORDER BY created_at DESC LIMIT 10')
        .all(runId) as Array<{ metadata_json: string }>;
      for (const ev of runEvents) {
        const trace = extractRouterTrace(ev.metadata_json);
        if (trace) return trace;
      }
    }

    if (taskId) {
      const taskEvents = this.tx.db
        .prepare('SELECT metadata_json FROM timeline_events WHERE task_id = ? ORDER BY created_at DESC LIMIT 20')
        .all(taskId) as Array<{ metadata_json: string }>;
      for (const ev of taskEvents) {
        const trace = extractRouterTrace(ev.metadata_json);
        if (trace) return trace;
      }
    }

    return null;
  }
}

function nonEmptyOrNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function dedupeReasons(reasons: RunFeedbackReason[]): RunFeedbackReason[] {
  return Array.from(new Set(reasons));
}

function parseReasons(raw: unknown): RunFeedbackReason[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: RunFeedbackReason[] = [];
    for (const item of parsed) {
      const check = RunFeedbackReasonSchema.safeParse(item);
      if (check.success && !valid.includes(check.data)) {
        valid.push(check.data);
      }
    }
    return valid;
  } catch {
    // Gracefully fallback if legacy reasons_json is malformed
    return [];
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    // Gracefully fallback if stored JSON is malformed
    return null;
  }
}

function extractRouterTrace(metadataJson: unknown): Record<string, unknown> | null {
  const metadata = parseJsonObject(metadataJson);
  if (!metadata) return null;
  const trace = metadata.routerTrace;
  if (trace && typeof trace === 'object' && !Array.isArray(trace)) {
    return trace as Record<string, unknown>;
  }
  return null;
}

function mapFeedback(row: Record<string, unknown>): RunFeedback {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    taskId: row.task_id ? String(row.task_id) : null,
    eventId: row.event_id ? String(row.event_id) : null,
    rating: String(row.rating) as RunFeedbackRating,
    reasons: parseReasons(row.reasons_json),
    note: String(row.note ?? ''),
    executorId: row.executor_id ? String(row.executor_id) : null,
    workerProfile: row.worker_profile ? String(row.worker_profile) : null,
    routerTrace: parseJsonObject(row.router_trace_json),
    contextSnapshotPath: row.context_snapshot_path ? String(row.context_snapshot_path) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
