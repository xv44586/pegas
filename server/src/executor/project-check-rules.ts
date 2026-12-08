import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { ProjectCheckRule, ProjectCheckRuleScope, Project, Task } from '@pegas/contracts';
import { taskExternalTaintKey } from '../mcp/external-mcp-run.js';
import { runWorkspacePolicy } from '../domain/workspace-policy.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectCommandProfile } from './project-command-approval.js';
import { bindingMatchesDisk, directoryIdentity, getCandidateSource, matchesSource, type DiskBinding } from './run-workspace-source.js';

const rulesKey = 'project_check.remembered.v1';

export function listProjectCheckRules(ops: OpsRepository) {
  return ops.getKv<ProjectCheckRule[]>(rulesKey) ?? [];
}

export function saveProjectCheckRule(ops: OpsRepository, scope: ProjectCheckRuleScope) {
  return ops.inTransaction(() => {
    const rules = listProjectCheckRules(ops);
    const existing = rules.find(rule => rule.digest === scope.digest);
    if (existing) return existing;
    const rule = { ...scope, id: randomUUID() };
    ops.setKv(rulesKey, [...rules, rule]);
    return rule;
  });
}

export function revokeProjectCheckRule(ops: OpsRepository, id: string) {
  ops.inTransaction(() => {
    const rules = listProjectCheckRules(ops);
    if (rules.some(rule => rule.id === id)) ops.setKv(rulesKey, rules.filter(rule => rule.id !== id));
  });
}

export function projectCheckRuleScope(ops: OpsRepository, task: Task, runId: string, root: string,
  checks: ProjectCommandProfile[], policy: string, parked?: { project: Project | null; worktreesDir: string; homeDir: string }): ProjectCheckRuleScope | undefined {
  const boundPolicy = runWorkspacePolicy(ops, runId);
  if (!task.projectId || task.workspaceMode.kind === 'directory' || task.activeRunId !== runId
    || !['running', 'waiting_approval'].includes(task.status) || !['ask', 'workspace_auto'].includes(policy)
    || (boundPolicy !== 'ask' && boundPolicy !== 'workspace_auto') || ops.getKv(taskExternalTaintKey(task.id))) return;
  // The standard check is always required. Only these registered, isolated extra checks may be remembered.
  if (checks.length < 2 || !checks.slice(1).every(check => check.id && check.command.length === 2
    && ['/usr/bin/pnpm', '/usr/local/bin/pnpm'].includes(check.command[0]) && check.command[1] === 'test')) return;
  const binding = ops.getKv<DiskBinding & { taskId: string; projectId: string }>(`run.workspace.${runId}`);
  if (!binding?.branchName || !binding.source.gitCommonDir || binding.projectId !== task.projectId
    || binding.taskId !== task.id || binding.workDir !== root) return;
  try {
    if (parked && (!bindingMatchesDisk(binding, parked.worktreesDir)
      || !matchesSource(binding.source, getCandidateSource(task, parked.project, parked.worktreesDir, parked.homeDir)))) return;
    if (root !== realpathSync(root) || binding.identity !== directoryIdentity(root)
      || binding.source.identity !== directoryIdentity(binding.source.gitCommonDir)) return;
  } catch { return; }
  const digest = createHash('sha256').update(JSON.stringify(['project_check', task.projectId, root, binding.identity,
    binding.source.path, binding.source.gitCommonDir, binding.source.identity, binding.branchName, checks])).digest('hex');
  return { digest, projectId: task.projectId, root, tool: 'project_check', checks };
}
