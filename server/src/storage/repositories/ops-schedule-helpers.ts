import type { AutomationDispatchMode } from '@pegas/contracts';
import type { TransactionManager } from '../db.js';

export interface ScheduleRecord {
  id: string;
  projectId: string | null;
  kind: string;
  title: string;
  prompt: string;
  cronOrRunAt: string;
  nextRunAt: string;
  enabled: boolean;
  dispatchMode: AutomationDispatchMode;
  until: string | null;
  timezone: string;
  consecutiveFailures: number;
}

export interface ScheduleUpdatePatch {
  title?: string;
  prompt?: string;
  cronOrRunAt?: string;
  nextRunAt?: string;
  until?: string | null;
  timezone?: string;
  enabled?: boolean;
  dispatchMode?: AutomationDispatchMode;
}

export function mapScheduleRow(r: Record<string, unknown>): ScheduleRecord {
  const title = String(r.title);
  let prompt = title;
  let until: string | null = null;
  let timezone = 'UTC';
  let consecutiveFailures = 0;
  try {
    const p = JSON.parse(String(r.payload_json ?? '{}')) as { prompt?: unknown; until?: unknown; timezone?: unknown; consecutiveFailures?: unknown };
    if (typeof p?.prompt === 'string' && p.prompt.trim()) prompt = p.prompt.trim();
    if (typeof p?.until === 'string' && p.until.trim()) until = p.until;
    if (typeof p?.timezone === 'string' && p.timezone.trim()) timezone = p.timezone.trim();
    if (typeof p?.consecutiveFailures === 'number' && Number.isFinite(p.consecutiveFailures)) consecutiveFailures = p.consecutiveFailures;
  } catch {
    // Keep safe defaults for malformed JSON.
  }
  return {
    id: String(r.id),
    projectId: r.project_id ? String(r.project_id) : null,
    kind: String(r.kind),
    title,
    prompt,
    cronOrRunAt: String(r.cron_or_run_at),
    nextRunAt: String(r.next_run_at ?? ''),
    enabled: Number(r.enabled) === 1,
    dispatchMode: (r.dispatch_mode === 'auto' ? 'auto' : 'off') as AutomationDispatchMode,
    until,
    timezone,
    consecutiveFailures,
  };
}

function parsePayloadObject(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Ignore malformed JSON.
  }
  return {};
}

export function updateScheduleRow(
  tx: TransactionManager,
  normalizeNextRunAt: (v: string) => string,
  id: string,
  patch: ScheduleUpdatePatch,
): ScheduleRecord | null {
  return tx.run(() => {
    const row = tx.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const payload = parsePayloadObject(row.payload_json);
    if (patch.prompt !== undefined) payload.prompt = patch.prompt;
    if (patch.timezone !== undefined) payload.timezone = patch.timezone;
    if (patch.until !== undefined) {
      if (patch.until) payload.until = patch.until;
      else delete payload.until;
    }
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : Number(row.enabled);
    const nextDispatchMode: AutomationDispatchMode = patch.dispatchMode ?? (row.dispatch_mode === 'auto' ? 'auto' : 'off');
    if (nextEnabled === 1 && nextDispatchMode === 'auto') {
      payload.consecutiveFailures = 0;
      delete payload.lastFailureReason;
    }
    const clearLastRun = patch.cronOrRunAt !== undefined || (patch.enabled === true && Number(row.enabled) === 0);
    tx.db
      .prepare(`
        UPDATE schedules
        SET title = ?, cron_or_run_at = ?, next_run_at = ?, enabled = ?, dispatch_mode = ?,
            last_run_at = CASE WHEN ? = 1 THEN NULL ELSE last_run_at END,
            payload_json = ?
        WHERE id = ?
      `)
      .run(
        patch.title ?? String(row.title),
        patch.cronOrRunAt ?? String(row.cron_or_run_at),
        normalizeNextRunAt(patch.nextRunAt ?? String(row.next_run_at ?? '')),
        nextEnabled,
        nextDispatchMode,
        clearLastRun ? 1 : 0,
        JSON.stringify(payload),
        id,
      );
    const updated = tx.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return updated ? mapScheduleRow(updated) : null;
  });
}

export function triggerScheduleRowNow(
  tx: TransactionManager,
  normalizeNextRunAt: (v: string) => string,
  id: string,
  nowIso: string,
): boolean {
  return tx.run(() => {
    const row = tx.db.prepare('SELECT payload_json FROM schedules WHERE id = ?').get(id) as { payload_json?: string } | undefined;
    if (!row) return false;
    const payload = parsePayloadObject(row.payload_json);
    payload.consecutiveFailures = 0;
    delete payload.lastFailureReason;
    const info = tx.db
      .prepare("UPDATE schedules SET enabled = 1, dispatch_mode = 'auto', next_run_at = ?, last_run_at = NULL, payload_json = ? WHERE id = ?")
      .run(normalizeNextRunAt(nowIso), JSON.stringify(payload), id);
    return Number(info.changes) > 0;
  });
}
