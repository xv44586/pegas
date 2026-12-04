import { z } from 'zod';
import { WorkerProfileIdSchema } from './domain.js';

export const McpServerConfigSchema = z.object({
  builtin: z.boolean().optional(),
  transport: z.enum(['http', 'stdio', 'streamable_http']),
  url: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  mode: z.enum(['shared', 'direct']).default('shared'),
  alwaysEager: z.boolean().default(false),
  idleTimeoutSec: z.number().int().default(600),
  writeRequiresApproval: z.boolean().default(false),
  taintsRun: z.boolean().default(false),
  defaultRisk: z.enum(['read', 'write']).default('write'),
  readTools: z.array(z.string()).default([]),
  writeTools: z.array(z.string()).default([]),
  exclusiveResource: z.enum(['none', 'cua', 'browser_profile']).default('none'),
  description: z.string().default(''),
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const ProfileCapabilitySchema = z.object({
  mcp: z.array(z.string()).default([]),
  defaultCore: z.string().default('builtin'),
});

export const RegistrySchema = z.object({
  version: z.number().int().default(1),
  mcpServers: z.record(McpServerConfigSchema).default({}),
  profiles: z.record(WorkerProfileIdSchema, ProfileCapabilitySchema).default({}),
});
export type RegistryConfig = z.infer<typeof RegistrySchema>;
