import type { TaskArtifactPayload } from '../../api/client.js';

export interface CumulativeFileItem {
  workspace?: string;
  path: string;
  add: number;
  del: number;
  branch?: string;
  baseRef?: string;
  artifactTitle: string;
}

export function collectCumulativeFiles(artifacts: TaskArtifactPayload[]): CumulativeFileItem[] {
  const byPath = new Map<string, CumulativeFileItem>();
  const ordered = [...artifacts].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const latestSnapshot = new Map<string, TaskArtifactPayload>();
  for (const artifact of ordered) {
    if (artifact.diff?.ownedSnapshot && artifact.diff.worktreePath) latestSnapshot.set(artifact.diff.worktreePath, artifact);
  }
  for (const art of ordered) {
    const workspace = art.diff?.ownedSnapshot ? art.diff.worktreePath : undefined;
    if (workspace && (latestSnapshot.get(workspace) !== art || (art.diff?.files.length === 0 && !art.diff.truncated))) continue;
    if (art.kind === 'diff' && art.diff?.files && art.diff.files.length > 0) {
      for (const file of art.diff.files) {
        byPath.set(JSON.stringify([workspace, file.path]), {
          workspace, path: file.path, add: file.add, del: file.del,
          branch: art.diff.branch, baseRef: art.diff.baseRef,
          artifactTitle: art.title,
        });
      }
    } else if (art.filePath) {
      byPath.set(JSON.stringify([workspace, art.filePath]), {
        workspace, path: art.filePath, add: 0, del: 0,
        branch: art.diff?.branch, baseRef: art.diff?.baseRef,
        artifactTitle: art.title,
      });
    }
  }
  return Array.from(byPath.values());
}
