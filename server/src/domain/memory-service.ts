import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MemoryItem } from '@pegas/contracts';
import { computeContentHash, type MemoryRepository } from '../storage/repositories/memory-repo.js';
import type { PrivacyMasker } from './privacy-masker.js';

export class MemoryService {
  constructor(
    private readonly repo: MemoryRepository,
    private readonly masker: PrivacyMasker,
    private readonly memoryDir: string,
    private readonly projectsDir: string,
  ) {}

  proposeCandidate(item: MemoryItem): { accepted: boolean; reason?: string } {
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

    this.repo.insert({ ...item, contentHash, status: 'candidate' });
    return { accepted: true };
  }

  deleteMemoryAndRefresh(memoryId: string, scope: 'user' | 'project', projectId: string | null): void {
    this.repo.tombstoneDelete(memoryId);
    this.renderPinnedFile(scope, projectId);
  }

  renderPinnedFile(scope: 'user' | 'project', projectId: string | null): string {
    const items = this.repo.listPinned(scope, projectId);
    const maxEntries = scope === 'user' ? 15 : 20;
    const pct = Math.round((items.length / maxEntries) * 100);
    const header = `<!-- AUTO-GENERATED FROM SQLITE. DO NOT EDIT MANUALLY. -->\n# Pinned Memory [${pct}% — ${items.length}/${maxEntries} entries]\n`;
    const body = items.map((m) => `- [${m.category}|${m.sourceType}] (${m.id}) ${m.content}`).join('\n');
    const dir = scope === 'user' ? this.memoryDir : join(this.projectsDir, projectId ?? 'default');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, 'pinned.md');
    const tmp = `${target}.tmp.${process.pid}`;
    writeFileSync(tmp, `${header}\n${body}\n`, { mode: 0o600 });
    renameSync(tmp, target);
    return target;
  }
}
