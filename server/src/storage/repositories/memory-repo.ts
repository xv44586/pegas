import { createHash } from 'node:crypto';
import type { MemoryItem, MemoryItemInput, MemoryScope, MemoryStatus } from '@pegas/contracts';
import { HttpError } from '../../domain/errors.js';
import { PrivacyMasker } from '../../domain/privacy-masker.js';
import type { TransactionManager } from '../db.js';

export interface AffectedMemoryScope {
  scope: MemoryScope;
  projectId: string | null;
}

export interface ArchiveExpiredResult {
  archivedCount: number;
  affectedScopes: AffectedMemoryScope[];
}

export function computeContentHash(content: string): string {
  return createHash('sha256').update(content.trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 24);
}

export class MemoryRepository {
  constructor(private readonly tx: TransactionManager) {}

  insert(item: MemoryItemInput): void {
    const hash = item.contentHash || computeContentHash(item.content);
    const sourceType = item.sourceType ?? 'model_inferred';
    const sourceEventIds = JSON.stringify(item.sourceEventIds ?? []);
    const keywords = item.keywords ?? '';
    const deletedAt = item.deletedAt ?? null;
    const expiresAt = item.expiresAt ?? null;
    const archivedAt = item.archivedAt ?? null;
    this.tx.run(() => {
      this.tx.db
        .prepare(`
          INSERT INTO memories (
            id, scope, project_id, tier, category, source_type, content, content_hash, keywords,
            source_task_id, source_event_ids, superseded_by, status, last_recalled_at, deleted_at,
            expires_at, archived_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          item.id, item.scope, item.projectId, item.tier, item.category, sourceType, item.content, hash, keywords,
          item.sourceTaskId, sourceEventIds, item.supersededBy, item.status, item.lastRecalledAt, deletedAt,
          expiresAt, archivedAt, item.createdAt, item.updatedAt,
        );
      if (item.status === 'active') {
        this.tx.db
          .prepare('INSERT INTO memories_fts (memory_id, scope, project_id, content, keywords) VALUES (?, ?, ?, ?, ?)')
          .run(item.id, item.scope, item.projectId ?? '', item.content, keywords);
      }
    });
  }

  getById(memoryId: string): MemoryItem | null {
    const row = this.tx.db
      .prepare('SELECT * FROM memories WHERE id = ? LIMIT 1')
      .get(memoryId) as Record<string, unknown> | undefined;
    return row ? mapMemory(row) : null;
  }

  confirmCandidate(
    memoryId: string,
    overrides?: { expiresAt?: string | null; nowIso?: string },
  ): MemoryItem | null {
    const now = overrides?.nowIso ?? new Date().toISOString();
    return this.tx.run(() => {
      const existing = this.tx.db
        .prepare("SELECT * FROM memories WHERE id = ? AND status = 'candidate' LIMIT 1")
        .get(memoryId) as Record<string, unknown> | undefined;
      if (!existing) return null;
      const scan = new PrivacyMasker().scanCandidateMemory(`${existing.content}\n${existing.keywords ?? ''}`);
      if (!scan.ok) throw new HttpError(400, 'privacy_blocked', scan.reason ?? 'Candidate memory did not pass review.');

      const resolvedExpiresAt = overrides && overrides.expiresAt !== undefined
        ? overrides.expiresAt
        : (existing.expires_at ? String(existing.expires_at) : null);

      this.tx.db
        .prepare("UPDATE memories SET status = 'active', expires_at = ?, updated_at = ? WHERE id = ?")
        .run(resolvedExpiresAt, now, memoryId);
      this.tx.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(memoryId);
      this.tx.db
        .prepare('INSERT INTO memories_fts (memory_id, scope, project_id, content, keywords) VALUES (?, ?, ?, ?, ?)')
        .run(
          memoryId,
          String(existing.scope),
          existing.project_id ? String(existing.project_id) : '',
          String(existing.content),
          String(existing.keywords ?? ''),
        );

      const updated = this.tx.db
        .prepare('SELECT * FROM memories WHERE id = ? LIMIT 1')
        .get(memoryId) as Record<string, unknown>;
      return mapMemory(updated);
    });
  }

  archiveExpired(nowIso = new Date().toISOString()): ArchiveExpiredResult {
    return this.tx.run(() => {
      const expiredRows = this.tx.db
        .prepare(`
          SELECT id, scope, project_id FROM memories
          WHERE status = 'active'
            AND expires_at IS NOT NULL
            AND expires_at <= ?
        `)
        .all(nowIso) as Array<{ id: string; scope: string; project_id: string | null }>;

      if (expiredRows.length === 0) {
        return { archivedCount: 0, affectedScopes: [] };
      }

      this.tx.db
        .prepare(`
          UPDATE memories
          SET status = 'archived', archived_at = ?, updated_at = ?
          WHERE status = 'active'
            AND expires_at IS NOT NULL
            AND expires_at <= ?
        `)
        .run(nowIso, nowIso, nowIso);

      const delFts = this.tx.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?');
      const scopeMap = new Map<string, AffectedMemoryScope>();
      for (const row of expiredRows) {
        delFts.run(String(row.id));
        const scope = String(row.scope) as MemoryScope;
        const projectId = row.project_id ? String(row.project_id) : null;
        const key = `${scope}:${projectId ?? ''}`;
        if (!scopeMap.has(key)) {
          scopeMap.set(key, { scope, projectId });
        }
      }

      return {
        archivedCount: expiredRows.length,
        affectedScopes: Array.from(scopeMap.values()),
      };
    });
  }

  tombstoneDelete(memoryId: string): void {
    const now = new Date().toISOString();
    this.tx.run(() => {
      this.tx.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(memoryId);
      this.tx.db
        .prepare("UPDATE memories SET status = 'deleted', content = '[DELETED]', deleted_at = ?, updated_at = ? WHERE id = ?")
        .run(now, now, memoryId);
    });
  }

  deleteHard(memoryId: string): void {
    this.tombstoneDelete(memoryId);
  }

  isTombstoned(scope: MemoryScope, projectId: string | null, contentHash: string): boolean {
    const row = this.tx.db
      .prepare("SELECT id FROM memories WHERE scope = ? AND COALESCE(project_id, '') = ? AND content_hash = ? AND status = 'deleted' LIMIT 1")
      .get(scope, projectId ?? '', contentHash) as { id: string } | undefined;
    return Boolean(row);
  }

  getByIds(ids: string[], nowIso = new Date().toISOString()): MemoryItem[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.tx.db
      .prepare(`
        SELECT * FROM memories
        WHERE id IN (${placeholders})
          AND status = 'active'
          AND (expires_at IS NULL OR expires_at > ?)
      `)
      .all(...ids, nowIso) as Array<Record<string, unknown>>;
    return rows.map(mapMemory);
  }

  listPinned(scope: MemoryScope, projectId: string | null, nowIso = new Date().toISOString()): MemoryItem[] {
    const rows = scope === 'user'
      ? (this.tx.db
          .prepare(`
            SELECT * FROM memories
            WHERE scope = 'user'
              AND tier = 'pinned'
              AND status = 'active'
              AND (expires_at IS NULL OR expires_at > ?)
            ORDER BY category, created_at, id
          `)
          .all(nowIso) as Array<Record<string, unknown>>)
      : (this.tx.db
          .prepare(`
            SELECT * FROM memories
            WHERE scope = 'project'
              AND project_id = ?
              AND tier = 'pinned'
              AND status = 'active'
              AND (expires_at IS NULL OR expires_at > ?)
            ORDER BY category, created_at, id
          `)
          .all(projectId, nowIso) as Array<Record<string, unknown>>);
    return rows.map(mapMemory);
  }

  listByStatus(
    scope: MemoryScope,
    projectId: string | null,
    status: MemoryStatus,
    nowIso = new Date().toISOString(),
  ): MemoryItem[] {
    if (status === 'active') {
      const rows = scope === 'user'
        ? (this.tx.db
            .prepare(`
              SELECT * FROM memories
              WHERE scope = 'user'
                AND status = 'active'
                AND (expires_at IS NULL OR expires_at > ?)
              ORDER BY category, created_at, id
            `)
            .all(nowIso) as Array<Record<string, unknown>>)
        : (this.tx.db
            .prepare(`
              SELECT * FROM memories
              WHERE scope = 'project'
                AND project_id = ?
                AND status = 'active'
                AND (expires_at IS NULL OR expires_at > ?)
              ORDER BY category, created_at, id
            `)
            .all(projectId, nowIso) as Array<Record<string, unknown>>);
      return rows.map(mapMemory);
    }

    const orderBy = status === 'archived' ? 'archived_at DESC, updated_at DESC, id' : 'updated_at DESC, id';
    const rows = scope === 'user'
      ? (this.tx.db
          .prepare(`SELECT * FROM memories WHERE scope = 'user' AND status = ? ORDER BY ${orderBy}`)
          .all(status) as Array<Record<string, unknown>>)
      : (this.tx.db
          .prepare(`SELECT * FROM memories WHERE scope = 'project' AND project_id = ? AND status = ? ORDER BY ${orderBy}`)
          .all(projectId, status) as Array<Record<string, unknown>>);
    return rows.map(mapMemory);
  }

  searchActive(query: string, projectId: string | null, limit = 5, nowIso = new Date().toISOString()): MemoryItem[] {
    const q = query.trim();
    if (!q) return [];
    if (q.length >= 3) {
      const rows = this.tx.db
        .prepare(`
          SELECT m.* FROM memories_fts f
          JOIN memories m ON m.id = f.memory_id
          WHERE memories_fts MATCH ?
            AND m.status = 'active'
            AND (m.expires_at IS NULL OR m.expires_at > ?)
            AND (m.scope = 'user' OR m.project_id = ?)
          ORDER BY bm25(memories_fts) ASC
          LIMIT ?
        `)
        .all(`"${q.replaceAll('"', '""')}"`, nowIso, projectId ?? '', limit) as Array<Record<string, unknown>>;
      if (rows.length > 0) return rows.map(mapMemory);
    }
    const fallback = this.tx.db
      .prepare(`
        SELECT * FROM memories
        WHERE status = 'active'
          AND (expires_at IS NULL OR expires_at > ?)
          AND (scope = 'user' OR project_id = ?)
          AND (instr(lower(content), lower(?)) > 0 OR instr(lower(keywords), lower(?)) > 0)
        ORDER BY updated_at DESC
        LIMIT ?
      `)
      .all(nowIso, projectId ?? '', q, q, limit) as Array<Record<string, unknown>>;
    return fallback.map(mapMemory);
  }
}

function mapMemory(row: Record<string, unknown>): MemoryItem {
  return {
    id: String(row.id),
    scope: String(row.scope) as MemoryItem['scope'],
    projectId: row.project_id ? String(row.project_id) : null,
    tier: String(row.tier) as MemoryItem['tier'],
    category: String(row.category) as MemoryItem['category'],
    sourceType: String(row.source_type ?? 'model_inferred') as MemoryItem['sourceType'],
    content: String(row.content),
    contentHash: String(row.content_hash ?? ''),
    keywords: String(row.keywords ?? ''),
    sourceTaskId: row.source_task_id ? String(row.source_task_id) : null,
    sourceEventIds: JSON.parse(String(row.source_event_ids ?? '[]')),
    supersededBy: row.superseded_by ? String(row.superseded_by) : null,
    status: String(row.status) as MemoryItem['status'],
    lastRecalledAt: row.last_recalled_at ? String(row.last_recalled_at) : null,
    deletedAt: row.deleted_at ? String(row.deleted_at) : null,
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    archivedAt: row.archived_at ? String(row.archived_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
