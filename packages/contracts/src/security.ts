import { z } from 'zod';

export const ActionPolicySchema = z.enum(['allow', 'auto_guard', 'ask', 'deny']);

export const GuardedActionCategorySchema = z.enum([
  'workspace_read',
  'workspace_write',
  'workspace_shell',
  'destructive_fs',
  'git_push',
  'git_merge',
  'external_network_write',
  'external_mcp_write',
  'persistent_state_write',
  'cross_workspace_access',
  'install_capability',
  'system_change',
]);

export const LastingWriteKindSchema = z.enum(['memory', 'schedule', 'desk', 'profile']);

export const ActionTaintContextSchema = z.object({
  scanTruncated: z.boolean().optional(),
  actionScanTruncated: z.boolean().optional(),
  observedExternalContent: z.boolean().default(false),
  outsideOnlyTargets: z.array(z.string()).default([]),
  lastingWriteKind: LastingWriteKindSchema.optional(),
  ownerIntentDigest: z.string().optional(),
});

export const PermissionPolicyConfigSchema = z.object({
  mode: z.enum(['read_only', 'ask', 'workspace_auto']).default('ask'),
  overrides: z.record(GuardedActionCategorySchema, ActionPolicySchema).default({}),
  maxConsecutiveBlocks: z.number().int().min(1).default(3),
  maxTotalBlocksPerRun: z.number().int().min(1).default(10),
});

export const ClassifierVerdictSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('allow'),
    reason: z.string(),
  }),
  z.object({
    decision: z.literal('block'),
    reason: z.string(),
    suggestedSafeAlternative: z.string().optional(),
  }),
  z.object({
    decision: z.literal('escalate_human'),
    reason: z.string(),
  }),
]);

export const CredentialProxyRouteSchema = z.object({
  id: z.string().min(1),
  allowedHost: z.string().min(1),
  keychainService: z.string().min(1),
  injectHeader: z.string().default('Authorization'),
  injectPrefix: z.string().default('Bearer '),
});

export type ActionPolicy = z.infer<typeof ActionPolicySchema>;
export type GuardedActionCategory = z.infer<typeof GuardedActionCategorySchema>;
export type LastingWriteKind = z.infer<typeof LastingWriteKindSchema>;
export type ActionTaintContext = z.infer<typeof ActionTaintContextSchema>;
export type PermissionPolicyConfig = z.infer<typeof PermissionPolicyConfigSchema>;
export type ClassifierVerdict = z.infer<typeof ClassifierVerdictSchema>;
export type CredentialProxyRoute = z.infer<typeof CredentialProxyRouteSchema>;
