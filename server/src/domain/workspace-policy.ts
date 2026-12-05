import type { OpsRepository } from '../storage/repositories/ops-repo.js';

const workspacePolicies = ['read_only', 'ask', 'workspace_auto'] as const;
export type ApprovalPolicy = typeof workspacePolicies[number];

export function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return workspacePolicies.some(policy => policy === value);
}

export function restrictWorkspacePolicy(policy: ApprovalPolicy, ...ceilings: unknown[]): ApprovalPolicy {
  let rank = workspacePolicies.indexOf(policy);
  for (const ceiling of ceilings) {
    if (ceiling == null) continue;
    rank = Math.min(rank, isApprovalPolicy(ceiling) ? workspacePolicies.indexOf(ceiling) : 0);
  }
  return workspacePolicies[rank]!;
}

const policyKey = (runId: string) => `run.workspace_policy.${runId}`;

export function runWorkspacePolicy(ops: OpsRepository, runId: string | null | undefined): unknown {
  return runId ? ops.getKv<unknown>(policyKey(runId)) : null;
}

export function bindRunWorkspacePolicy(ops: OpsRepository, runId: string, policy: ApprovalPolicy, ...ceilings: unknown[]): ApprovalPolicy {
  const effective = restrictWorkspacePolicy(policy, runWorkspacePolicy(ops, runId), ...ceilings);
  ops.setKv(policyKey(runId), effective);
  return effective;
}
