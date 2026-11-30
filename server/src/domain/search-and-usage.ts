import type { TransactionManager } from '../storage/db.js';

export type UsageDimension = 'project' | 'model' | 'source' | 'executor';

export interface UsageBreakdownRow {
  key: string;
  label: string;
  projectName: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface GlobalSearchHit {
  entityType: 'task' | 'artifact';
  entityId: string;
  projectId: string | null;
  title: string;
  snippet: string;
}

export class SearchAndUsageService {
  constructor(private readonly tx: TransactionManager) {}

  aggregateUsage(sinceIso: string, dimension: UsageDimension): UsageBreakdownRow[] {
    const colMap: Record<UsageDimension, string> = {
      project: "CASE WHEN usage_records.source = 'chat' THEN 'chat' ELSE COALESCE(usage_records.project_id, 'unassigned') END",
      model: "usage_records.provider || '/' || usage_records.model",
      source: 'usage_records.source',
      executor: "COALESCE(usage_records.executor_id, 'control-plane')",
    };
    const keyExpr = colMap[dimension];
    const projectNameExpr = dimension === 'project'
      ? "CASE WHEN usage_records.source = 'chat' THEN NULL ELSE MAX(projects.name) END"
      : 'NULL';
    const rows = this.tx.db
      .prepare(`
        SELECT
          ${keyExpr} AS grp,
          ${projectNameExpr} AS project_name,
          COALESCE(SUM(input_tokens), 0) AS inp,
          COALESCE(SUM(output_tokens), 0) AS outp,
          COALESCE(SUM(cache_read_tokens), 0) AS cread,
          COALESCE(SUM(estimated_cost_usd), 0) AS cost
        FROM usage_records
        LEFT JOIN projects ON projects.id = usage_records.project_id
        WHERE usage_records.created_at >= ?
        GROUP BY grp
        ORDER BY (inp + outp) DESC
      `)
      .all(sinceIso) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const key = String(r.grp);
      const inputTokens = Number(r.inp ?? 0);
      const outputTokens = Number(r.outp ?? 0);
      return {
        key,
        label: dimension === 'project'
          ? (key === 'chat' ? '快速回复（chat）' : String(r.project_name ?? (key === 'unassigned' ? '未归属' : key)))
          : key,
        projectName: r.project_name ? String(r.project_name) : null,
        inputTokens,
        outputTokens,
        cacheReadTokens: Number(r.cread ?? 0),
        totalTokens: inputTokens + outputTokens,
        estimatedCostUsd: Number(Number(r.cost ?? 0).toFixed(4)),
      };
    });
  }

  indexTaskOrArtifact(entry: { entityType: 'task' | 'artifact'; entityId: string; projectId: string | null; title: string; body: string }): void {
    this.tx.run(() => {
      this.tx.db
        .prepare('DELETE FROM tasks_artifacts_fts WHERE entity_type = ? AND entity_id = ?')
        .run(entry.entityType, entry.entityId);
      this.tx.db
        .prepare('INSERT INTO tasks_artifacts_fts (entity_type, entity_id, project_id, title, body) VALUES (?, ?, ?, ?, ?)')
        .run(entry.entityType, entry.entityId, entry.projectId ?? '', entry.title, entry.body);
    });
  }

  globalSearch(query: string, limit = 20): GlobalSearchHit[] {
    const q = query.trim();
    if (!q) return [];
    if (q.length >= 3) {
      const rows = this.tx.db
        .prepare(`
          SELECT entity_type, entity_id, project_id, title, substr(body, 1, 160) AS snippet
          FROM tasks_artifacts_fts
          WHERE tasks_artifacts_fts MATCH ?
          ORDER BY bm25(tasks_artifacts_fts) ASC
          LIMIT ?
        `)
        .all(q, limit) as Array<Record<string, unknown>>;
      if (rows.length > 0) {
        return rows.map((r) => ({
          entityType: String(r.entity_type) as 'task' | 'artifact',
          entityId: String(r.entity_id),
          projectId: r.project_id ? String(r.project_id) : null,
          title: String(r.title),
          snippet: String(r.snippet ?? ''),
        }));
      }
    }
    const like = `%${q}%`;
    const ftsLike = this.tx.db
      .prepare('SELECT entity_type, entity_id, project_id, title, substr(body, 1, 160) AS snippet FROM tasks_artifacts_fts WHERE title LIKE ? OR body LIKE ? LIMIT ?')
      .all(like, like, limit) as Array<Record<string, unknown>>;
    if (ftsLike.length > 0) {
      return ftsLike.map((r) => ({
        entityType: String(r.entity_type) as 'task' | 'artifact',
        entityId: String(r.entity_id),
        projectId: r.project_id ? String(r.project_id) : null,
        title: String(r.title),
        snippet: String(r.snippet ?? ''),
      }));
    }
    const fallback = this.tx.db
      .prepare('SELECT id, project_id, title, substr(intent, 1, 160) AS snippet FROM tasks WHERE title LIKE ? OR intent LIKE ? ORDER BY updated_at DESC LIMIT ?')
      .all(like, like, limit) as Array<Record<string, unknown>>;
    return fallback.map((r) => ({
      entityType: 'task',
      entityId: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      title: String(r.title),
      snippet: String(r.snippet ?? ''),
    }));
  }

  searchHistory(query: string, limit = 10): Array<{ eventId: string; taskId: string | null; content: string }> {
    const q = query.trim();
    if (!q) return [];
    const rows = q.length >= 3
      ? (this.tx.db
          .prepare('SELECT event_id, task_id, content FROM timeline_events_fts WHERE timeline_events_fts MATCH ? ORDER BY bm25(timeline_events_fts) ASC LIMIT ?')
          .all(q, limit) as Array<Record<string, unknown>>)
      : (this.tx.db
          .prepare('SELECT id AS event_id, task_id, content FROM timeline_events WHERE content LIKE ? ORDER BY created_at DESC LIMIT ?')
          .all(`%${q}%`, limit) as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      eventId: String(r.event_id),
      taskId: r.task_id ? String(r.task_id) : null,
      content: String(r.content),
    }));
  }
}
