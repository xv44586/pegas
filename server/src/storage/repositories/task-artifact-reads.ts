import type { ArtifactKind, ProjectArtifactMetadata } from '@pegas/contracts';
import type { TransactionManager } from '../db.js';
import type { ArtifactRow } from './task-repo.js';

const OWNED_DIFF = `a.kind = 'diff' AND a.direction = 'outbound'
  AND (a.run_id IS NULL OR EXISTS (SELECT 1 FROM runs r WHERE r.id = a.run_id AND r.task_id = a.task_id))`;

export function queryTaskArtifacts(tx: TransactionManager, taskId: string, scopeDiffs: boolean): ArtifactRow[] {
  const scope = scopeDiffs ? `AND (a.kind <> 'diff' OR (${OWNED_DIFF}))` : '';
  const rows = tx.db.prepare(`
    SELECT a.id, a.task_id, a.run_id, a.kind, a.title, a.file_path, a.mime_type, a.created_at, a.project_json
    FROM artifacts a WHERE a.task_id = ? ${scope} ORDER BY a.created_at DESC
  `).all(taskId);
  return rows.map((row) => ({
    id: String(row.id), taskId: String(row.task_id), runId: row.run_id ? String(row.run_id) : null,
    kind: String(row.kind) as ArtifactKind, title: String(row.title), filePath: String(row.file_path),
    mimeType: String(row.mime_type), createdAt: String(row.created_at),
    ...(typeof row.project_json === 'string' ? { project: JSON.parse(row.project_json) as ProjectArtifactMetadata } : {}),
  }));
}

export function queryTaskDiffPath(tx: TransactionManager, taskId: string, id: string): string | null {
  const row = tx.db.prepare(`
    SELECT a.file_path FROM artifacts a
    WHERE a.id = ? AND a.task_id = ? AND ${OWNED_DIFF}
  `).get(id, taskId);
  return typeof row?.file_path === 'string' ? row.file_path : null;
}
