import { z } from 'zod';

export const CredentialProxyRouteSchema = z.object({
  id: z.string().min(1),
  allowedHost: z.string().min(1),
  keychainService: z.string().min(1),
  injectHeader: z.string().default('Authorization'),
  injectPrefix: z.string().default('Bearer '),
});

export type CredentialProxyRoute = z.infer<typeof CredentialProxyRouteSchema>;
