import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ProgressCheckpoint {
  taskId: string;
  runId: string;
  executorId: string;
  status: 'running' | 'parked_for_approval' | 'parked_for_clarification' | 'completed' | 'failed';
  completedSteps: string[];
  remainingSteps: string[];
  keyDecisions: string[];
  blockedReason: string | null;
  pendingApprovalId: string | null;
  approvalDigest?: string | null;
  executorSessionRef: string | null;
  updatedAt: string;
}

export function getProgressFilePath(artifactsDir: string, taskId: string): string {
  return join(artifactsDir, taskId, 'progress.md');
}

export function writeProgressCheckpoint(artifactsDir: string, cp: ProgressCheckpoint): string {
  const dir = join(artifactsDir, cp.taskId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, 'progress.md');
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, formatProgressCheckpoint(cp), { mode: 0o600 });
  renameSync(tmp, target);
  return target;
}

export function readProgressCheckpoint(artifactsDir: string, taskId: string): string {
  const target = getProgressFilePath(artifactsDir, taskId);
  if (!existsSync(target)) return '';
  return readFileSync(target, 'utf-8').trim();
}

export function formatProgressCheckpoint(cp: ProgressCheckpoint) {
  const lines = [
    `# Task Progress Checkpoint (${cp.taskId})`,
    '',
    `- **Last Run**: \`${cp.runId}\` (\`${cp.executorId}\`)`,
    `- **Status**: \`${cp.status}\``,
    `- **Updated At**: ${cp.updatedAt}`,
    cp.executorSessionRef ? `- **Executor Session Ref**: \`${cp.executorSessionRef}\`` : '',
    cp.pendingApprovalId ? `- **Pending Approval**: \`${cp.pendingApprovalId}\`` : '',
    cp.approvalDigest ? `- **Approval Lock SHA-256**: \`${cp.approvalDigest}\`` : '',
    cp.blockedReason ? `- **Blocked Reason**: ${cp.blockedReason}` : '',
    '',
    '## Completed',
    ...(cp.completedSteps.length > 0 ? cp.completedSteps.map((s) => `- [x] ${s}`) : ['- (none yet)']),
    '',
    '## Remaining',
    ...(cp.remainingSteps.length > 0 ? cp.remainingSteps.map((s) => `- [ ] ${s}`) : ['- Continue task objective']),
    '',
    '## Key Decisions',
    ...(cp.keyDecisions.length > 0 ? cp.keyDecisions.map((s) => `- ${s}`) : ['- (none)']),
    '',
  ].filter((l) => l !== '');

  return lines.join('\n') + '\n';
}
