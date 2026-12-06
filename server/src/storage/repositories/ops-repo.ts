import { randomUUID } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import { ReminderApprovalPrefix, ReminderScheduleKind, type ApprovalActionKind, type AutomationDispatchMode, type DecisionContext, type ResolvedApproval } from '@pegas/contracts';
import type { TransactionManager } from '../db.js';

// Match the expression indexed by Migration 012 without changing raw occurrence stamps.
const SCHEDULE_DUE_INSTANT = "COALESCE(CASE WHEN lower(trim(next_run_at)) != 'now' THEN julianday(next_run_at) END, -1)";

const HAS_TZ_OFFSET = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;

function normalizeNextRunAt(value: string): string {
  const trimmed = value.trim();
  if (!HAS_TZ_OFFSET.test(trimmed)) return trimmed;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
}

export interface ApprovalRecord {
  id: string;
  taskId: string;
  runId: string;
  actionKind: ApprovalActionKind;
  summary: string;
  payloadPreview: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  resolutionNote: string | null;
  consumedByRunId: string | null;
  resolvedAt: string | null;
  createdAt: string;
  decisionContext?: DecisionContext;
}

function mapApproval(row: Record<string, unknown>): ApprovalRecord {
  const payloadPreview = String(row.payload_preview);
  let decisionContext: DecisionContext | undefined;
  try {
    decisionContext = (JSON.parse(payloadPreview) as { decisionContext?: DecisionContext } | null)?.decisionContext;
  } catch {
    // Plain-text payload preview without structured decisionContext.
  }
  return {
    id: String(row.id), taskId: String(row.task_id), runId: String(row.run_id), actionKind: row.action_kind as ApprovalActionKind,
    summary: String(row.summary), payloadPreview, status: row.status as ApprovalRecord['status'],
    resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
    consumedByRunId: row.consumed_by_run_id ? String(row.consumed_by_run_id) : null,
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null, createdAt: String(row.created_at),
    ...(decisionContext ? { decisionContext } : {}),
  };
}

export interface UsageInsert {
  source: 'router' | 'chat' | 'executor' | 'briefing' | 'memory' | 'asr';
  projectId: string | null;
  taskId: string | null;
  runId: string | null;
  executorId: string | null;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number | null;
}

export interface CapabilityOrConnection {
  id: string;
  entryKind: 'connection' | 'capability';
  name: string;
  status: 'active' | 'disabled' | 'needs_auth';
  configJson: string;
  installPath: string | null;
  createdAt: string;
  updatedAt: string;
}

export class OpsRepository {
  #dailySpendStatement?: StatementSync;

  constructor(private readonly tx: TransactionManager) {}

  inTransaction<T>(callback: () => T): T {
    return this.tx.run(callback);
  }

  getPendingApprovalKind(id: string): ApprovalActionKind | null {
    const row = this.tx.db.prepare("SELECT action_kind FROM approvals WHERE id = ? AND status = 'pending'")
      .get(id) as { action_kind: ApprovalActionKind } | undefined;
    return row?.action_kind ?? null;
  }

  expireBudgetContinuation(taskId: string): void {
    this.tx.db.prepare("UPDATE approvals SET status = 'expired', resolved_at = ? WHERE task_id = ? AND status = 'pending' AND action_kind = 'budget_override'")
      .run(new Date().toISOString(), taskId);
  }

  expireRunApprovals(taskId: string, runId: string): void {
    this.tx.db.prepare("UPDATE approvals SET status = 'expired', resolved_at = ? WHERE task_id = ? AND run_id = ? AND status = 'pending'")
      .run(new Date().toISOString(), taskId, runId);
  }

  expireApproval(id: string, note: string): boolean {
    const result = this.tx.db.prepare(`
      UPDATE approvals SET status = 'expired', resolution_note = ?, resolved_at = ?
      WHERE id = ? AND status = 'pending'
    `).run(note, new Date().toISOString(), id);
    return Number(result.changes) > 0;
  }

  getKv<T>(key: string): T | null {
    const row = this.tx.db.prepare('SELECT value_json FROM kv_state WHERE key = ?').get(key) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : null;
  }

  pageKvPrefix<T>(prefix: string, after: string, limit: number): Array<{ key: string; value: T }> {
    const rows = this.tx.db.prepare('SELECT key, value_json FROM kv_state WHERE key >= ? AND key < ? AND key > ? ORDER BY key LIMIT ?')
      .all(prefix, prefix + '\uffff', after, limit) as Array<{ key: string; value_json: string }>;
    return rows.map(row => ({ key: row.key, value: JSON.parse(row.value_json) as T }));
  }

  setKv(key: string, value: unknown): void {
    this.tx.db
      .prepare('INSERT INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at')
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  insertKvIfAbsent(key: string, value: unknown): boolean {
    return Boolean(this.tx.db.prepare('INSERT INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
      .run(key, JSON.stringify(value), new Date().toISOString()).changes);
  }

  deleteKv(key: string): void {
    this.tx.db.prepare('DELETE FROM kv_state WHERE key = ?').run(key);
  }

  createApproval(rec: Omit<ApprovalRecord, 'resolutionNote' | 'consumedByRunId' | 'resolvedAt'>): void {
    this.tx.db
      .prepare(`
        INSERT INTO approvals (id, task_id, run_id, action_kind, summary, payload_preview, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(rec.id, rec.taskId, rec.runId, rec.actionKind, rec.summary, rec.payloadPreview, rec.status, rec.createdAt);
  }

  getApproval(id: string): ApprovalRecord | null {
    const row = this.tx.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
    return row ? mapApproval(row) : null;
  }

  resolveApproval(id: string, status: 'approved' | 'rejected', note: string | null, consumedByRunId: string | null = null): ApprovalRecord | null {
    const now = new Date().toISOString();
    return this.tx.run(() => {
      const existing = this.getApproval(id);
      if (existing?.status !== 'pending') return null;
      this.tx.db
        .prepare('UPDATE approvals SET status = ?, resolution_note = ?, resolved_at = ?, consumed_by_run_id = ? WHERE id = ?')
        .run(status, note, now, consumedByRunId, id);
      return { ...existing, status, resolutionNote: note, consumedByRunId, resolvedAt: now };
    });
  }

  listPendingApprovals(): ApprovalRecord[] {
    const rows = this.tx.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapApproval);
  }

  listResolvedApprovalsForTask(taskId: string): ResolvedApproval[] {
    return this.tx.db.prepare(`
      SELECT id, run_id AS runId, summary, status, resolution_note AS resolutionNote, resolved_at AS resolvedAt
      FROM approvals WHERE task_id = ? AND action_kind != 'budget_override'
        AND status IN ('approved', 'rejected', 'expired')
      ORDER BY resolved_at ASC, id ASC
    `).all(taskId) as unknown as ResolvedApproval[];
  }

  recordUsage(u: UsageInsert): void {
    this.tx.db
      .prepare(`
        INSERT INTO usage_records (
          source, project_id, task_id, run_id, executor_id, provider, model,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        u.source, u.projectId, u.taskId, u.runId, u.executorId, u.provider, u.model,
        u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.estimatedCostUsd,
        new Date().toISOString(),
      );
  }

  dailySpendUsd(sinceIso: string): number {
    const statement = this.#dailySpendStatement ??= this.tx.db.prepare(
      'SELECT COALESCE(SUM(estimated_cost_usd), 0) AS total FROM usage_records WHERE created_at >= ?',
    );
    const row = statement.get(sinceIso) as { total: number };
    return Number(row?.total ?? 0);
  }

  upsertCapability(item: CapabilityOrConnection): void {
    this.tx.db
      .prepare(`
        INSERT INTO connections_and_capabilities (id, entry_kind, name, status, config_json, install_path, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          config_json = excluded.config_json,
          install_path = excluded.install_path,
          updated_at = excluded.updated_at
      `)
      .run(item.id, item.entryKind, item.name, item.status, item.configJson, item.installPath, item.createdAt, item.updatedAt);
  }

  listCapabilities(kind?: 'connection' | 'capability'): CapabilityOrConnection[] {
    const rows = kind
      ? (this.tx.db.prepare('SELECT * FROM connections_and_capabilities WHERE entry_kind = ? ORDER BY name').all(kind) as Array<Record<string, unknown>>)
      : (this.tx.db.prepare('SELECT * FROM connections_and_capabilities ORDER BY entry_kind, name').all() as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      id: String(r.id),
      entryKind: String(r.entry_kind) as 'connection' | 'capability',
      name: String(r.name),
      status: String(r.status) as CapabilityOrConnection['status'],
      configJson: String(r.config_json ?? '{}'),
      installPath: r.install_path ? String(r.install_path) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  appendAudit(entry: { taskId: string | null; runId: string; entryType: string; summary: string; detail: unknown }): void {
    this.tx.db
      .prepare('INSERT INTO run_audit_entries (task_id, run_id, entry_type, summary, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(entry.taskId, entry.runId, entry.entryType, entry.summary, JSON.stringify(entry.detail), new Date().toISOString());
  }

  listDueSchedules(nowIso: string) {
    const rows = this.tx.db
      .prepare(`
        SELECT * FROM schedules
        WHERE enabled = 1 AND dispatch_mode = 'auto' AND ${SCHEDULE_DUE_INSTANT} <= julianday(?)
        ORDER BY ${SCHEDULE_DUE_INSTANT}, next_run_at ASC LIMIT 20
      `)
      .all(normalizeNextRunAt(nowIso)) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      projectId: row.project_id ? String(row.project_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      kind: String(row.kind),
      title: String(row.title),
      cronOrRunAt: String(row.cron_or_run_at),
      nextRunAt: String(row.next_run_at),
      createdAt: String(row.created_at),
      lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
      payloadJson: String(row.payload_json),
    }));
  }

  getScheduleTarget(id: string) {
    const row = this.tx.db.prepare('SELECT task_id, project_id, dispatch_mode FROM schedules WHERE id = ?').get(id);
    return row ? {
      taskId: row.task_id ? String(row.task_id) : null,
      projectId: row.project_id ? String(row.project_id) : null,
      dispatchMode: row.dispatch_mode === 'auto' ? 'auto' : 'off',
    } : null;
  }

  initializeScheduleRun(id: string, nextRunAt: string): void {
    this.tx.db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(normalizeNextRunAt(nextRunAt), id);
  }

  listSchedules(limit = 50, options: { enabledOnly?: boolean; telegramAccount?: string | null; offset?: number } = {}): Array<{ id: string; projectId: string | null; kind: string; title: string; cronOrRunAt: string; nextRunAt: string; enabled: boolean; dispatchMode: AutomationDispatchMode; until: string | null; consecutiveFailures: number }> {
    const rows = this.tx.db
      .prepare(`SELECT * FROM schedules
        WHERE (? = 0 OR (enabled = 1 AND dispatch_mode = 'auto'))
          AND (? = 1 OR (kind != ? AND id NOT LIKE ?) OR json_extract(payload_json, '$.reminderTelegramAccount') = ?)
        ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(Number(options.enabledOnly ?? false), Number(options.telegramAccount === undefined),
        ReminderScheduleKind, ReminderApprovalPrefix + '%', options.telegramAccount ?? null, limit, options.offset ?? 0) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      kind: String(r.kind),
      title: String(r.title),
      cronOrRunAt: String(r.cron_or_run_at),
      nextRunAt: String(r.next_run_at ?? ''),
      enabled: Number(r.enabled) === 1,
      dispatchMode: r.dispatch_mode === 'auto' ? 'auto' : 'off',
      ...(() => {
        try {
          const p = JSON.parse(String(r.payload_json ?? '{}')) as { until?: unknown; consecutiveFailures?: unknown };
          return {
            until: typeof p?.until === 'string' && p.until.trim() ? p.until : null,
            consecutiveFailures: typeof p?.consecutiveFailures === 'number' && Number.isFinite(p.consecutiveFailures) ? p.consecutiveFailures : 0,
          };
        } catch {
          return { until: null, consecutiveFailures: 0 };
        }
      })(),
    }));
  }

  createSchedule(input: {
    id?: string;
    projectId?: string | null;
    taskId?: string | null;
    kind: string;
    title: string;
    cronOrRunAt: string;
    nextRunAt: string;
    payload?: Record<string, unknown>;
    dispatchMode?: AutomationDispatchMode;
    enabled?: boolean;
  }): { id: string; dispatchMode: AutomationDispatchMode } {
    const id = input.id ?? `sched-${randomUUID().slice(0, 8)}`;
    const defaultMode: AutomationDispatchMode =
      input.kind === 'daily_briefing' || input.kind === 'follow_up' ? 'auto' : 'off';
    const dispatchMode = input.dispatchMode ?? defaultMode;
    this.tx.db
      .prepare(`
        INSERT INTO schedules (id, project_id, task_id, kind, title, cron_or_run_at, payload_json, enabled, next_run_at, created_at, dispatch_mode)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.projectId ?? null,
        input.taskId ?? null,
        input.kind,
        input.title,
        input.cronOrRunAt,
        JSON.stringify(input.payload ?? {}),
        input.enabled === false ? 0 : 1,
        normalizeNextRunAt(input.nextRunAt),
        new Date().toISOString(),
        dispatchMode,
      );
    return { id, dispatchMode };
  }

  updateScheduleDispatchMode(id: string, dispatchMode: AutomationDispatchMode): boolean {
    const info = this.tx.db.prepare('UPDATE schedules SET dispatch_mode = ? WHERE id = ?').run(dispatchMode, id);
    return Number(info.changes) > 0;
  }

  cancelSchedule(id: string, kind?: string, telegramAccount?: string | null): boolean {
    const info = this.tx.db.prepare(`UPDATE schedules SET enabled = 0 WHERE id = ? AND enabled = 1 AND (? IS NULL OR kind = ?)
      AND (? = 1 OR json_extract(payload_json, '$.reminderTelegramAccount') = ?)`)
      .run(id, kind ?? null, kind ?? null, Number(telegramAccount === undefined), telegramAccount ?? null);
    return Number(info.changes) > 0;
  }

  markScheduleRun(id: string, nowIso: string, nextRunIso: string): void {
    this.tx.db
      .prepare('UPDATE schedules SET last_run_at = ?, next_run_at = ? WHERE id = ?')
      .run(nowIso, normalizeNextRunAt(nextRunIso), id);
  }

  disableSchedule(id: string, lastRunAt: string | null): void {
    this.tx.db
      .prepare('UPDATE schedules SET enabled = 0, last_run_at = ? WHERE id = ?')
      .run(lastRunAt, id);
  }

  createCustomSchedule(input: {
    id: string;
    projectId?: string | null;
    title: string;
    prompt: string;
    cronOrRunAt: string;
    nextRunAt: string;
    until?: string | null;
    timezone?: string;
  }): void {
    const payload: Record<string, unknown> = {
      prompt: input.prompt,
      timezone: input.timezone || 'UTC',
      ...(input.until ? { until: input.until } : {}),
    };
    this.tx.db.prepare(`
      INSERT INTO schedules (id, project_id, kind, title, cron_or_run_at, next_run_at, enabled, dispatch_mode, payload_json, created_at)
      VALUES (?, ?, 'custom_cron', ?, ?, ?, 1, 'auto', ?, ?)
    `).run(
      input.id,
      input.projectId ?? null,
      input.title,
      input.cronOrRunAt,
      normalizeNextRunAt(input.nextRunAt),
      JSON.stringify(payload),
      new Date().toISOString(),
    );
  }

  recordScheduleFailure(id: string, reason: string, maxFailures = 3, occurrenceKey?: string): { consecutiveFailures: number; tripped: boolean } {
    const row = this.tx.db.prepare('SELECT payload_json FROM schedules WHERE id = ?').get(id) as { payload_json?: string } | undefined;
    if (!row) return { consecutiveFailures: 0, tripped: false };
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(row.payload_json ?? '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const prev = typeof payload.consecutiveFailures === 'number' && Number.isFinite(payload.consecutiveFailures) ? payload.consecutiveFailures : 0;
    const recorded = Array.isArray(payload.recordedOccurrences)
      ? payload.recordedOccurrences.filter((x): x is string => typeof x === 'string')
      : [];
    if (occurrenceKey && (payload.lastRecordedOccurrence === occurrenceKey || recorded.includes(occurrenceKey))) {
      return { consecutiveFailures: prev, tripped: prev >= maxFailures };
    }
    const next = prev + 1;
    const tripped = next >= maxFailures;
    payload.consecutiveFailures = next;
    payload.lastFailureReason = reason.slice(0, 300);
    if (occurrenceKey) {
      payload.lastRecordedOccurrence = occurrenceKey;
      payload.recordedOccurrences = [...recorded, occurrenceKey].slice(-20);
    }
    if (tripped) {
      this.tx.db.prepare("UPDATE schedules SET payload_json = ?, dispatch_mode = 'off' WHERE id = ?").run(JSON.stringify(payload), id);
    } else {
      this.tx.db.prepare('UPDATE schedules SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), id);
    }
    return { consecutiveFailures: next, tripped };
  }

  resetScheduleFailures(id: string, occurrenceKey?: string): void {
    const row = this.tx.db.prepare('SELECT payload_json FROM schedules WHERE id = ?').get(id) as { payload_json?: string } | undefined;
    if (!row) return;
    try {
      const parsed = JSON.parse(String(row.payload_json ?? '{}')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const recorded = Array.isArray(parsed.recordedOccurrences)
        ? parsed.recordedOccurrences.filter((x): x is string => typeof x === 'string')
        : [];
      if (occurrenceKey && (parsed.lastRecordedOccurrence === occurrenceKey || recorded.includes(occurrenceKey))) {
        return;
      }
      if (!parsed.consecutiveFailures && !occurrenceKey) return;
      parsed.consecutiveFailures = 0;
      delete parsed.lastFailureReason;
      if (occurrenceKey) {
        parsed.lastRecordedOccurrence = occurrenceKey;
        parsed.recordedOccurrences = [...recorded, occurrenceKey].slice(-20);
      }
      this.tx.db.prepare('UPDATE schedules SET payload_json = ? WHERE id = ?').run(JSON.stringify(parsed), id);
    } catch {
      // ignore malformed payload
    }
  }
}
