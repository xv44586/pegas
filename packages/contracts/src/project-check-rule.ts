export interface ProjectCheckRuleScope {
  digest: string;
  projectId: string;
  root: string;
  tool: 'project_check';
  checks: Array<{ name: string; image: string; command: [string, ...string[]]; timeoutSeconds: number }>;
}

export interface ProjectCheckRule extends ProjectCheckRuleScope {
  id: string;
}
