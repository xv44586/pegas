import { createHash } from 'node:crypto';
import type { Project, Task } from '@pegas/contracts';

export function workspaceSelectionDigest(task: Task, project: Project | null): string {
  return createHash('sha256').update(JSON.stringify([task.workspaceMode, project?.workspacePaths, project?.archivedAt])).digest('hex');
}
