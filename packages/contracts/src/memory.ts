import { z } from 'zod';

export const MemoryScopeSchema = z.enum(['user', 'project']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;
export const MemoryTierSchema = z.enum(['pinned', 'archive']);
export const MemoryCategorySchema = z.enum(['preference', 'decision', 'fact', 'pitfall', 'rejected']);
export const MemorySourceTypeSchema = z.enum(['user_explicit', 'external_obs', 'model_inferred']);
export const MemoryStatusSchema = z.enum(['candidate', 'active', 'archived', 'superseded', 'deleted']);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const MemoryItemSchema = z.object({
  id: z.string().min(1),
  scope: MemoryScopeSchema,
  projectId: z.string().nullable(),
  tier: MemoryTierSchema,
  category: MemoryCategorySchema,
  sourceType: MemorySourceTypeSchema.default('model_inferred'),
  content: z.string().min(1),
  contentHash: z.string().default(''),
  keywords: z.string().default(''),
  sourceTaskId: z.string().nullable(),
  sourceEventIds: z.array(z.string()).default([]),
  supersededBy: z.string().nullable(),
  status: MemoryStatusSchema,
  lastRecalledAt: z.string().nullable(),
  deletedAt: z.string().nullable().default(null),
  expiresAt: z.string().nullable().default(null),
  archivedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MemoryItem = z.infer<typeof MemoryItemSchema>;
export type MemoryItemInput = z.input<typeof MemoryItemSchema>;

export type ParseMemoryUntilResult =
  | { ok: true; expiresAt: string }
  | { ok: false; error: string };

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function parseMemoryUntil(until: string): ParseMemoryUntilResult {
  if (typeof until !== 'string') {
    return { ok: false, error: 'Invalid memory until value: expected YYYY-MM-DD or ISO-8601 timestamp.' };
  }
  const trimmed = until.trim();
  if (!trimmed) {
    return { ok: false, error: 'Invalid memory until value: empty string is not allowed.' };
  }

  const dateMatch = DATE_ONLY_RE.exec(trimmed);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return { ok: false, error: `Invalid calendar date in until: "${trimmed}".` };
    }
    const iso = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999)).toISOString();
    return { ok: true, expiresAt: iso };
  }

  const dtMatch = ISO_DATETIME_RE.exec(trimmed);
  if (dtMatch) {
    const year = Number(dtMatch[1]);
    const month = Number(dtMatch[2]);
    const day = Number(dtMatch[3]);
    const hour = Number(dtMatch[4]);
    const minute = Number(dtMatch[5]);
    const second = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;
    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return { ok: false, error: `Invalid ISO-8601 date/time in until: "${trimmed}".` };
    }
    if (dtMatch[8] !== 'Z') {
      const tzHour = Number(dtMatch[10]);
      const tzMin = Number(dtMatch[11]);
      if (tzHour > 23 || tzMin > 59) {
        return { ok: false, error: `Invalid timezone offset in until: "${trimmed}".` };
      }
    }
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) {
      return { ok: false, error: `Unparseable ISO-8601 timestamp in until: "${trimmed}".` };
    }
    return { ok: true, expiresAt: new Date(ms).toISOString() };
  }

  return {
    ok: false,
    error: `Invalid memory until format: "${trimmed}". Expected YYYY-MM-DD or ISO-8601 timestamp (e.g. 2026-12-06 or 2026-12-06T23:59:59Z).`,
  };
}
