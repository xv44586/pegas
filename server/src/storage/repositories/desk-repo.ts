import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { CreateDeskInput, DeskConfig, DeskSnapshot, UpdateDeskInput } from '@pegas/contracts';
import type { TransactionManager } from '../db.js';

function mapDesk(r: Record<string, unknown>): DeskConfig {
  return {
    id: String(r.id),
    name: String(r.name),
    dir_path: String(r.dir_path),
    role_id: String(r.role_id),
    rules_filename: String(r.rules_filename),
    output_dirname: String(r.output_dirname),
    trigger_mode: String(r.trigger_mode) as DeskConfig['trigger_mode'],
    interval_min: Number(r.interval_min),
    debounce_ms: Number(r.debounce_ms),
    approval_policy: String(r.approval_policy) as DeskConfig['approval_policy'],
    dispatch_mode: String(r.dispatch_mode ?? 'observe') as DeskConfig['dispatch_mode'],
    enabled: Number(r.enabled),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

function mapSnapshot(r: Record<string, unknown>): DeskSnapshot {
  return {
    desk_id: String(r.desk_id),
    subdir: String(r.subdir),
    rule_hash: String(r.rule_hash),
    rule_snapshot: String(r.rule_snapshot),
    files_hash: String(r.files_hash),
    files_manifest_json: String(r.files_manifest_json),
    status: String(r.status) as DeskSnapshot['status'],
    progress: r.progress !== null && r.progress !== undefined ? String(r.progress) : null,
    last_note: r.last_note !== null && r.last_note !== undefined ? String(r.last_note) : null,
    last_run_id: r.last_run_id !== null && r.last_run_id !== undefined ? String(r.last_run_id) : null,
    last_checked_at: Number(r.last_checked_at),
    updated_at: Number(r.updated_at),
  };
}

export class DeskRepository {
  constructor(private readonly tx: TransactionManager) {}

  listDesks(): DeskConfig[] {
    const rows = this.tx.db.prepare('SELECT * FROM desks ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map(mapDesk);
  }

  getDesk(id: string): DeskConfig | null {
    const row = this.tx.db.prepare('SELECT * FROM desks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapDesk(row) : null;
  }

  createDesk(input: CreateDeskInput): DeskConfig {
    const now = Date.now();
    const rec: DeskConfig = {
      id: randomUUID(),
      name: input.name.trim(),
      dir_path: resolve(input.dir_path.trim()),
      role_id: input.role_id || 'general',
      rules_filename: input.rules_filename || 'DESK.md',
      output_dirname: input.output_dirname || '_out',
      trigger_mode: input.trigger_mode ?? 'poll',
      interval_min: input.interval_min ?? 31,
      debounce_ms: input.debounce_ms ?? 4000,
      approval_policy: input.approval_policy ?? 'deny_on_prompt',
      dispatch_mode: input.dispatch_mode ?? 'observe',
      enabled: input.enabled === false ? 0 : 1,
      created_at: now,
      updated_at: now,
    };
    this.tx.db
      .prepare(`
        INSERT INTO desks (
          id, name, dir_path, role_id, rules_filename, output_dirname,
          trigger_mode, interval_min, debounce_ms, approval_policy, dispatch_mode, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        rec.id, rec.name, rec.dir_path, rec.role_id, rec.rules_filename, rec.output_dirname,
        rec.trigger_mode, rec.interval_min, rec.debounce_ms, rec.approval_policy, rec.dispatch_mode, rec.enabled, rec.created_at, rec.updated_at,
      );
    return rec;
  }

  updateDesk(id: string, patch: UpdateDeskInput): DeskConfig | null {
    const cur = this.getDesk(id);
    if (!cur) return null;
    const next: DeskConfig = {
      ...cur,
      name: patch.name !== undefined ? patch.name.trim() : cur.name,
      dir_path: patch.dir_path !== undefined ? resolve(patch.dir_path.trim()) : cur.dir_path,
      role_id: patch.role_id ?? cur.role_id,
      rules_filename: patch.rules_filename ?? cur.rules_filename,
      output_dirname: patch.output_dirname ?? cur.output_dirname,
      trigger_mode: patch.trigger_mode ?? cur.trigger_mode,
      interval_min: patch.interval_min ?? cur.interval_min,
      debounce_ms: patch.debounce_ms ?? cur.debounce_ms,
      approval_policy: patch.approval_policy ?? cur.approval_policy,
      dispatch_mode: patch.dispatch_mode ?? cur.dispatch_mode,
      enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled,
      updated_at: Date.now(),
    };
    this.tx.db
      .prepare(`
        UPDATE desks SET
          name = ?, dir_path = ?, role_id = ?, rules_filename = ?, output_dirname = ?,
          trigger_mode = ?, interval_min = ?, debounce_ms = ?, approval_policy = ?, dispatch_mode = ?, enabled = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        next.name, next.dir_path, next.role_id, next.rules_filename, next.output_dirname,
        next.trigger_mode, next.interval_min, next.debounce_ms, next.approval_policy, next.dispatch_mode, next.enabled, next.updated_at, id,
      );
    return next;
  }

  deleteDesk(id: string): boolean {
    const info = this.tx.db.prepare('DELETE FROM desks WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  listSnapshots(deskId: string): DeskSnapshot[] {
    const rows = this.tx.db
      .prepare('SELECT * FROM desk_snapshots WHERE desk_id = ? ORDER BY subdir ASC')
      .all(deskId) as Array<Record<string, unknown>>;
    return rows.map(mapSnapshot);
  }

  getSnapshot(deskId: string, subdir: string): DeskSnapshot | null {
    const row = this.tx.db
      .prepare('SELECT * FROM desk_snapshots WHERE desk_id = ? AND subdir = ?')
      .get(deskId, subdir) as Record<string, unknown> | undefined;
    return row ? mapSnapshot(row) : null;
  }

  upsertSnapshot(snap: DeskSnapshot): void {
    this.tx.db
      .prepare(`
        INSERT INTO desk_snapshots (
          desk_id, subdir, rule_hash, rule_snapshot, files_hash, files_manifest_json,
          status, progress, last_note, last_run_id, last_checked_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(desk_id, subdir) DO UPDATE SET
          rule_hash = excluded.rule_hash,
          rule_snapshot = excluded.rule_snapshot,
          files_hash = excluded.files_hash,
          files_manifest_json = excluded.files_manifest_json,
          status = excluded.status,
          progress = excluded.progress,
          last_note = excluded.last_note,
          last_run_id = excluded.last_run_id,
          last_checked_at = excluded.last_checked_at,
          updated_at = excluded.updated_at
      `)
      .run(
        snap.desk_id, snap.subdir, snap.rule_hash, snap.rule_snapshot, snap.files_hash, snap.files_manifest_json,
        snap.status, snap.progress ?? null, snap.last_note ?? null, snap.last_run_id ?? null, snap.last_checked_at, snap.updated_at,
      );
  }

  touchSnapshotChecked(deskId: string, subdir: string, nowMs: number): void {
    this.tx.db
      .prepare('UPDATE desk_snapshots SET last_checked_at = ? WHERE desk_id = ? AND subdir = ?')
      .run(nowMs, deskId, subdir);
  }

  recoverInterruptedSnapshots(nowMs = Date.now()): number {
    const info = this.tx.db
      .prepare("UPDATE desk_snapshots SET status = 'interrupted', updated_at = ? WHERE status = 'running'")
      .run(nowMs);
    return Number(info.changes);
  }

  interruptUnverifiedApproval(runId: string, note: string): void {
    this.tx.db.prepare(`
      UPDATE desk_snapshots SET status = 'interrupted', progress = NULL, last_note = ?, updated_at = ?
      WHERE last_run_id = ? AND progress = 'waiting_approval'
    `).run(note, Date.now(), runId);
  }

  resolveApprovalSnapshot(runId: string, decision: 'approved' | 'rejected', note: string | null): boolean {
    const now = Date.now();
    const status = decision === 'approved' ? 'completed' : 'failed';
    const progress = decision === 'approved' ? 'approved_resumed' : null;
    const summary = decision === 'approved'
      ? `审批已通过并转入续跑${note ? `：${note}` : ''}`
      : `人工已拒绝审批${note ? `：${note}` : ''}`;
    const info = this.tx.db
      .prepare("UPDATE desk_snapshots SET status = ?, progress = ?, last_note = ?, updated_at = ? WHERE last_run_id = ? AND progress = 'waiting_approval'")
      .run(status, progress, summary.slice(0, 200), now, runId);
    return Number(info.changes) > 0;
  }
}
