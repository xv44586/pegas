import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseMemoryUntil,
  type MemoryItem,
  type MemoryItemInput,
  type MemoryScope,
} from '@pegas/contracts';
import {
  computeContentHash,
  type AffectedMemoryScope,
  type MemoryRepository,
} from '../storage/repositories/memory-repo.js';
import type { PrivacyMasker } from './privacy-masker.js';

export interface SweepExpiredResult {
  archivedCount: number;
  refreshedFiles: string[];
  affectedScopes: AffectedMemoryScope[];
}

function resolveOptionalExpiry(input: {
  until?: string;
  expiresAt?: string | null;
}): { ok: true; expiresAt: string | null; provided: boolean } | { ok: false; error: string } {
  if (input.until !== undefined) {
    const parsed = parseMemoryUntil(input.until);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return { ok: true, expiresAt: parsed.expiresAt, provided: true };
  }
  if (input.expiresAt !== undefined) {
    if (input.expiresAt === null) return { ok: true, expiresAt: null, provided: true };
    const parsed = parseMemoryUntil(input.expiresAt);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return { ok: true, expiresAt: parsed.expiresAt, provided: true };
  }
  return { ok: true, expiresAt: null, provided: false };
}

export class MemoryService {
  constructor(
    private readonly repo: MemoryRepository,
    private readonly masker: PrivacyMasker,
    private readonly memoryDir: string,
    private readonly projectsDir: string,
  ) {}

  proposeCandidate(
    item: MemoryItemInput & { until?: string },
  ): { accepted: boolean; reason?: string; expiresAt?: string | null } {
    const expiry = resolveOptionalExpiry({ until: item.until, expiresAt: item.expiresAt });
    if (!expiry.ok) return { accepted: false, reason: expiry.error };

    const scan = this.masker.scanCandidateMemory(item.content);
    if (!scan.ok) return { accepted: false, reason: scan.reason };

    // Guard: external_obs can never be promoted directly to preference/instruction
    if (item.sourceType === 'external_obs' && item.category === 'preference') {
      return { accepted: false, reason: 'External observations cannot be promoted to user preferences.' };
    }

    const contentHash = item.contentHash || computeContentHash(item.content);
    if (this.repo.isTombstoned(item.scope, item.projectId, contentHash)) {
      return { accepted: false, reason: 'Blocked by Tombstone: this memory was explicitly deleted by the user.' };
    }

    const { until: _unusedUntil, ...rest } = item;
    this.repo.insert({
      ...rest,
      contentHash,
      status: 'candidate',
      expiresAt: expiry.expiresAt,
      archivedAt: null,
    });
    return { accepted: true, expiresAt: expiry.expiresAt };
  }

  createMemory(
    item: MemoryItemInput & { until?: string },
    nowIso?: string,
  ): { ok: true; item: MemoryItem } | { ok: false; error: string } {
    const expiry = resolveOptionalExpiry({ until: item.until, expiresAt: item.expiresAt });
    if (!expiry.ok) return { ok: false, error: expiry.error };

    const { until: _unusedUntil, ...rest } = item;
    const contentHash = rest.contentHash || computeContentHash(rest.content);
    const fullItem: MemoryItem = {
      ...rest,
      sourceType: rest.sourceType ?? 'user_explicit',
      contentHash,
      keywords: rest.keywords ?? '',
      sourceEventIds: rest.sourceEventIds ?? [],
      deletedAt: rest.deletedAt ?? null,
      expiresAt: expiry.expiresAt,
      archivedAt: rest.archivedAt ?? null,
    };

    this.repo.insert(fullItem);
    if (fullItem.status === 'active' && fullItem.tier === 'pinned') {
      this.renderPinnedFile(fullItem.scope, fullItem.projectId, nowIso);
    }
    return { ok: true, item: fullItem };
  }

  confirmCandidate(
    memoryId: string,
    options?: { until?: string; expiresAt?: string | null; nowIso?: string },
  ): { ok: true; item: MemoryItem } | { ok: false; error: string } {
    const expiry = resolveOptionalExpiry({ until: options?.until, expiresAt: options?.expiresAt });
    if (!expiry.ok) return { ok: false, error: expiry.error };

    const updated = this.repo.confirmCandidate(memoryId, {
      ...(expiry.provided ? { expiresAt: expiry.expiresAt } : {}),
      ...(options?.nowIso ? { nowIso: options.nowIso } : {}),
    });
    if (!updated) return { ok: false, error: 'Candidate memory not found.' };

    if (updated.tier === 'pinned') {
      this.renderPinnedFile(updated.scope, updated.projectId, options?.nowIso);
    }
    return { ok: true, item: updated };
  }

  sweepExpiredAndRefresh(nowIso = new Date().toISOString()): SweepExpiredResult {
    const { archivedCount, affectedScopes } = this.repo.archiveExpired(nowIso);
    if (archivedCount === 0) {
      return { archivedCount: 0, refreshedFiles: [], affectedScopes: [] };
    }
    const refreshedFiles = affectedScopes.map(({ scope, projectId }) =>
      this.renderPinnedFile(scope, projectId, nowIso),
    );
    return { archivedCount, refreshedFiles, affectedScopes };
  }

  deleteMemoryAndRefresh(memoryId: string, scope: MemoryScope, projectId: string | null): void {
    this.repo.tombstoneDelete(memoryId);
    this.renderPinnedFile(scope, projectId);
  }

  renderPinnedFile(scope: MemoryScope, projectId: string | null, nowIso = new Date().toISOString()): string {
    const items = this.repo.listPinned(scope, projectId, nowIso);
    const maxEntries = scope === 'user' ? 15 : 20;
    const pct = Math.round((items.length / maxEntries) * 100);
    const header = `<!-- AUTO-GENERATED FROM SQLITE. DO NOT EDIT MANUALLY. -->\n# Pinned Memory [${pct}% — ${items.length}/${maxEntries} entries]\n`;
    const body = items
      .map((m) => {
        const untilTag = m.expiresAt ? ` [until ${m.expiresAt.slice(0, 10)}]` : '';
        return `- [${m.category}|${m.sourceType}] (${m.id}) ${m.content}${untilTag}`;
      })
      .join('\n');
    const dir = scope === 'user' ? this.memoryDir : join(this.projectsDir, projectId ?? 'default');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, 'pinned.md');
    const tmp = `${target}.tmp.${process.pid}`;
    writeFileSync(tmp, `${header}\n${body}\n`, { mode: 0o600 });
    renameSync(tmp, target);
    return target;
  }
}
