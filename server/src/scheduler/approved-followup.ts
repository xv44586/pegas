import type { Project, Task } from '@pegas/contracts';
import type { ApprovalPolicy } from '../domain/workspace-policy.js';

export interface ApprovedFollowUp {
  sourceTaskId: string;
  sourceRunId: string;
  workspaceMode: Task['workspaceMode'];
  primaryPath: string | null;
  projectId: string | null;
  policy: ApprovalPolicy;
  telegramAccount: string | null;
}

export const approvedFollowUpKey = (scheduleId: string) => `schedule.approved_followup.${scheduleId}`;
export const approvedFollowUpTaskKey = (taskId: string) => `task.approved_followup.${taskId}`;

export function followUpWorkspaceMatches(approval: ApprovedFollowUp, task: Task, project: Project | null): boolean {
  const primary = project?.workspacePaths.find(path => path.isPrimary)?.path ?? null;
  return approval.sourceTaskId === task.id && approval.projectId === task.projectId
    && approval.projectId === (project?.id ?? null) && !project?.archivedAt && approval.primaryPath === primary
    && JSON.stringify(approval.workspaceMode) === JSON.stringify(task.workspaceMode) && task.status !== 'cancelled';
}
