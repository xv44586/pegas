import { randomUUID } from 'node:crypto';
import { HttpError } from '../domain/errors.js';
import { makeProjectArtifact, MAX_PROJECT_ARTIFACTS } from '../domain/project-artifacts.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ArtifactRow, TaskRepository } from '../storage/repositories/task-repo.js';
import type { ExecutorEvent } from './adapter.js';

export function recordRunArtifact(
  tasks: TaskRepository,
  taskId: string,
  runId: string,
  event: Extract<ExecutorEvent, { type: 'artifact_produced' }>,
  projectDeclarations: unknown[],
): void {
  if (event.kind === 'project') {
    if (projectDeclarations.length < MAX_PROJECT_ARTIFACTS) {
      projectDeclarations.push({ path: event.filePath, title: event.title });
    }
    return;
  }
  tasks.insertArtifact({
    id: `art-${randomUUID().slice(0, 8)}`, taskId, runId, kind: event.kind,
    title: event.title, filePath: event.filePath, mimeType: event.mimeType, createdAt: new Date().toISOString(),
  });
}

export function prepareRunProjects(
  ops: OpsRepository,
  taskId: string,
  runId: string,
  declarations: unknown[],
  roots: string[],
): ArtifactRow[] {
  const artifacts = new Map<string, ArtifactRow>();
  for (const input of declarations.slice(0, MAX_PROJECT_ARTIFACTS)) {
    try {
      const artifact = makeProjectArtifact({ taskId, runId, input, source: 'delivery', roots });
      if (!artifacts.has(artifact.id)) artifacts.set(artifact.id, artifact);
    } catch (error) {
      ops.appendAudit({
        taskId, runId, entryType: 'artifact_skipped', summary: '项目产物未能通过目录或 Git 校验。',
        detail: { code: error instanceof HttpError ? error.code : 'project_registration_failed' },
      });
    }
  }
  return [...artifacts.values()];
}
