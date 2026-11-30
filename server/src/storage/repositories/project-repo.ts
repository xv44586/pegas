import type { Project } from '@pegas/contracts';
import type { TransactionManager } from '../db.js';

export class ProjectRepository {
  constructor(private readonly tx: TransactionManager) {}

  listActive(): Project[] {
    const rows = this.tx.db
      .prepare('SELECT * FROM projects WHERE archived_at IS NULL ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapProject);
  }

  getById(id: string): Project | null {
    const row = this.tx.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapProject(row) : null;
  }

  archive(id: string): void {
    const now = new Date().toISOString();
    this.tx.db.prepare('UPDATE projects SET archived_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
  }

  upsert(project: Project): void {
    this.tx.db
      .prepare(`
        INSERT INTO projects (
          id, name, description, workspace_paths_json, worktree_bootstrap_cmd,
          default_executor, merge_policy, allowed_connection_ids_json, archived_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          workspace_paths_json = excluded.workspace_paths_json,
          worktree_bootstrap_cmd = excluded.worktree_bootstrap_cmd,
          default_executor = excluded.default_executor,
          merge_policy = excluded.merge_policy,
          allowed_connection_ids_json = excluded.allowed_connection_ids_json,
          archived_at = excluded.archived_at,
          updated_at = excluded.updated_at
      `)
      .run(
        project.id, project.name, project.description, JSON.stringify(project.workspacePaths),
        project.worktreeBootstrapCmd, project.defaultExecutor, project.mergePolicy,
        JSON.stringify(project.allowedConnectionIds), project.archivedAt, project.createdAt, project.updatedAt,
      );
  }
}

function mapProject(row: Record<string, unknown>): Project {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    workspacePaths: JSON.parse(String(row.workspace_paths_json ?? '[]')),
    worktreeBootstrapCmd: row.worktree_bootstrap_cmd ? String(row.worktree_bootstrap_cmd) : null,
    defaultExecutor: String(row.default_executor),
    mergePolicy: String(row.merge_policy) as Project['mergePolicy'],
    allowedConnectionIds: JSON.parse(String(row.allowed_connection_ids_json ?? '[]')),
    archivedAt: row.archived_at ? String(row.archived_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
