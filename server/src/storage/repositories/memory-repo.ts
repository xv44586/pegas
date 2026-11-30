import { createHash } from 'node:crypto';
import type { MemoryItem } from '@pegas/contracts';
import type { TransactionManager } from '../db.js';

export function computeContentHash(content: string): string {
  return createHash('sha256').update(content.trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 24);
}

export class MemoryRepository {
  constructor(private readonly tx: TransactionManager) {}

  insert(item: MemoryItem): void {
    const hash = item.contentHash || computeContentHash(item.content);
    const sourceType = item.sourceType ?? 'model_inferred';
    const sourceEventIds = JSON.stringify(item.sourceEventIds ?? []);
    this.tx.run(() => {
      this.tx.db
        .prepare(`
          INSERT INTO memories (
            id, scope, project_id, tier, category, source_type, content, content_hash, keywords,
            source_task_id, source_event_ids, superseded_by, status, last_recalled_at, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          item.id, item.scope, item.projectId, item.tier, item.category, sourceType, item.content, hash, item.keywords,
          item.sourceTaskId, sourceEventIds, item.supersededBy, item.status, item.lastRecalledAt, item.deletedAt ?? null,
          item.createdAt, item.updatedAt,
        );
      if (item.status === 'active') {
        this.tx.db
          .prepare('INSERT INTO memories_fts (memory_id, scope, project_id, content, keywords) VALUES (?, ?, ?, ?, ?)')
          .run(item.id, item.scope, item.projectId ?? '', item.content, item.keywords);
      }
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

  isTombstoned(scope: 'user' | 'project', projectId: string | null, contentHash: string): boolean {
    const row = this.tx.db
      .prepare("SELECT id FROM memories WHERE scope = ? AND COALESCE(project_id, '') = ? AND content_hash = ? AND status = 'deleted' LIMIT 1")
      .get(scope, projectId ?? '', contentHash) as { id: string } | undefined;
    return Boolean(row);
  }

  getByIds(ids: string[]): MemoryItem[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.tx.db
      .prepare(`SELECT * FROM memories WHERE id IN (${placeholders}) AND status = 'active'`)
      .all(...ids) as Array<Record<string, unknown>>;
    return rows.map(mapMemory);
  }

  listPinned(scope: 'user' | 'project', projectId: string | null): MemoryItem[] {
    const rows = scope === 'user'
      ? (this.tx.db
          .prepare("SELECT * FROM memories WHERE scope = 'user' AND tier = 'pinned' AND status = 'active' ORDER BY category, created_at, id")
          .all() as Array<Record<string, unknown>>)
      : (this.tx.db
          .prepare("SELECT * FROM memories WHERE scope = 'project' AND project_id = ? AND tier = 'pinned' AND status = 'active' ORDER BY category, created_at, id")
          .all(projectId) as Array<Record<string, unknown>>);
    return rows.map(mapMemory);
  }

  searchActive(query: string, projectId: string | null, limit = 5): MemoryItem[] {
    const q = query.trim();
    if (!q) return [];
    if (q.length >= 3) {
      const rows = this.tx.db
        .prepare(`
          SELECT m.* FROM memories_fts f
          JOIN memories m ON m.id = f.memory_id
          WHERE memories_fts MATCH ?
            AND m.status = 'active'
            AND (m.scope = 'user' OR m.project_id = ?)
          ORDER BY bm25(memories_fts) ASC
          LIMIT ?
        `)
        .all(q, projectId ?? '', limit) as Array<Record<string, unknown>>;
      if (rows.length > 0) return rows.map(mapMemory);
    }
    const like = `%${q}%`;
    const fallback = this.tx.db
      .prepare(`
        SELECT * FROM memories
        WHERE status = 'active'
          AND (scope = 'user' OR project_id = ?)
          AND (content LIKE ? OR keywords LIKE ?)
        ORDER BY updated_at DESC
        LIMIT ?
      `)
      .all(projectId ?? '', like, like, limit) as Array<Record<string, unknown>>;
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
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
