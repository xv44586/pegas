export class ManualVersionConflictError extends Error {}
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
import { HttpError } from './errors.js';
import type { PrivacyMasker } from './privacy-masker.js';

export interface SweepExpiredResult {
  archivedCount: number;
  refreshedFiles: string[];
  affectedScopes: AffectedMemoryScope[];
}

const OPS_STATE_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  {
    label: 'run_lifecycle_status',
    pattern: /\b(?:run-[a-z0-9]{6,}|task-[a-z0-9]{6,})\b[^\n]*\b(?:started|running|succeeded|completed|failed|exited|cancelled)\b/i,
  },
  {
    label: 'process_or_port_state',
    pattern: /\b(?:pid\s*[:=]?\s*\d+|listening on (?:https?:\/\/)?(?:127\.0\.0\.1|localhost):\d+|exit(?:ed with)? code \d+)\b/i,
  },
  {
    label: 'transient_progress_state',
    pattern: /^(?:currently|now)\s+(?:running|building|compiling|testing|waiting|idle)\b|^(?:当前正在|正在运行|运行成功|进程\s*PID|监听端口)/i,
  },
];

export function isOpsStateNoise(content: string): { noisy: boolean; label?: string } {
  const trimmed = content.trim();
  for (const rule of OPS_STATE_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { noisy: true, label: rule.label };
    }
  }
  return { noisy: false };
}

function normalizeForDedup(text: string): string {
  return text
    .toLowerCase()
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/[`'".,!?;:()[\]{}，。！？；：（）【】《》、]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isRestatementOfExisting(content: string, existingTexts: string[]): boolean {
  const normCandidate = normalizeForDedup(content);
  if (!normCandidate) return false;
  const candTokens = new Set(normCandidate.split(' ').filter(Boolean));

  for (const raw of existingTexts) {
    const normExisting = normalizeForDedup(raw);
    if (!normExisting) continue;
    if (normCandidate === normExisting) return true;

    const minLen = Math.min(normCandidate.length, normExisting.length);
    const maxLen = Math.max(normCandidate.length, normExisting.length);
    if (minLen >= 10 && minLen / maxLen >= 0.8 && (normCandidate.includes(normExisting) || normExisting.includes(normCandidate))) {
      return true;
    }

    if (candTokens.size >= 3) {
      const exTokens = new Set(normExisting.split(' ').filter(Boolean));
      if (exTokens.size >= 3) {
        let intersection = 0;
        for (const tok of candTokens) {
          if (exTokens.has(tok)) intersection += 1;
        }
        const union = candTokens.size + exTokens.size - intersection;
        if (union > 0 && intersection / union >= 0.85) return true;
      }
    }
  }
  return false;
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

  searchActive(query: string, projectId: string | null, limit: number): MemoryItem[] {
    return this.repo.searchActive(query, projectId, limit);
  }

  proposeCandidate(
    item: MemoryItemInput & { until?: string },
  ): { accepted: boolean; reason?: string; expiresAt?: string | null } {
    const expiry = resolveOptionalExpiry({ until: item.until, expiresAt: item.expiresAt });
    if (!expiry.ok) return { accepted: false, reason: expiry.error };

    const scan = this.masker.scanCandidateMemory(`${item.content}\n${item.keywords ?? ''}`);
    if (!scan.ok) return { accepted: false, reason: scan.reason };

    // Guard: external_obs can never be promoted directly to preference/instruction
    if (item.sourceType === 'external_obs' && item.category === 'preference') {
      return { accepted: false, reason: 'External observations cannot be promoted to user preferences.' };
    }

    // Guard: filter transient operational state noise for inferred/external candidates
    if (item.sourceType !== 'user_explicit') {
      const opsCheck = isOpsStateNoise(item.content);
      if (opsCheck.noisy) {
        return { accepted: false, reason: `Filtered transient ops state noise (${opsCheck.label}).` };
      }
    }

    // Guard: filter restatements of already-active/candidate memories or manual.md
    const existingTexts = [
      ...this.repo.listByStatus(item.scope, item.projectId, 'active').map((m) => m.content),
      ...this.repo.listByStatus(item.scope, item.projectId, 'candidate').map((m) => m.content),
      ...this.#readManualLines(item.scope, item.projectId),
    ];
    if (isRestatementOfExisting(item.content, existingTexts)) {
      return { accepted: false, reason: 'Filtered duplicate restatement of existing active memory or manual.md.' };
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
    const scan = this.masker.scanCandidateMemory(`${item.content}\n${item.keywords ?? ''}`);
    if (!scan.ok) {
      throw new HttpError(
        400,
        'privacy_blocked',
        scan.reason ?? 'Blocked memory content containing raw secret or prompt injection.',
      );
    }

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

  deleteMemoryAndRefresh(memoryId: string): void {
    const item = this.repo.getById(memoryId);
    if (!item) return;
    this.repo.tombstoneDelete(memoryId);
    this.renderPinnedFile(item.scope, item.projectId);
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
    const tmp = `${target}.tmp.${randomUUID()}`;
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, `${header}\n${body}\n`);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, target);
    } finally {
      rmSync(tmp, { force: true });
    }
    return target;
  }

  refreshExistingPinnedFiles(): void {
    if (!lstatSync(this.memoryDir).isDirectory() || !lstatSync(this.projectsDir).isDirectory()) {
      throw new Error('Pegas memory projection folders must be real directories.');
    }
    if (existsSync(join(this.memoryDir, 'pinned.md'))) this.renderPinnedFile('user', null);
    for (const entry of readdirSync(this.projectsDir, { withFileTypes: true })) {
      if (!existsSync(join(this.projectsDir, entry.name, 'pinned.md'))) continue;
      if (!entry.isDirectory()) throw new Error('Cannot reconcile a non-directory Pegas project memory.');
      this.renderPinnedFile('project', entry.name);
    }
  }

  readManual(): { content: string; path: string; updatedAt: string | null; version: string } {
    const manualPath = join(this.memoryDir, 'manual.md');
    if (!existsSync(manualPath)) {
      return { content: '', path: manualPath, updatedAt: null, version: '' };
    }
    const lst = lstatSync(manualPath);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      throw new Error('manual.md must be a regular file.');
    }
    const content = readFileSync(manualPath, 'utf-8');
    const version = createHash('sha256').update(content).digest('hex');
    return { content, path: manualPath, updatedAt: lst.mtime.toISOString(), version };
  }

  writeManual(content: string, expectedVersion?: string): { ok: true; bytes: number; updatedAt: string; version: string } {
    const bytes = Buffer.byteLength(content, 'utf-8');
    if (bytes > 65_536) {
      throw new Error('manual.md exceeds 64 KiB limit.');
    }
    mkdirSync(this.memoryDir, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(this.memoryDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error('Pegas memory directory must be a real directory.');
    }
    const manualPath = join(this.memoryDir, 'manual.md');
    let currentVersion = '';
    if (existsSync(manualPath)) {
      const lst = lstatSync(manualPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error('manual.md must be a regular file.');
      }
      currentVersion = createHash('sha256').update(readFileSync(manualPath, 'utf-8')).digest('hex');
    }
    if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
      throw new ManualVersionConflictError('manual.md 已被其他地方更新，请重新加载后再保存。');
    }
    const tmpPath = join(this.memoryDir, `.manual.md.tmp.${process.pid}.${Date.now()}`);
    writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpPath, manualPath);
    const version = createHash('sha256').update(content).digest('hex');
    return { ok: true, bytes, updatedAt: new Date().toISOString(), version };
  }

  #readManualLines(scope: MemoryScope, projectId: string | null): string[] {
    const dir = scope === 'user' ? this.memoryDir : join(this.projectsDir, projectId ?? 'default');
    const manualPath = join(dir, 'manual.md');
    if (!existsSync(manualPath)) return [];
    return readFileSync(manualPath, 'utf-8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('<!--'));
  }
}
