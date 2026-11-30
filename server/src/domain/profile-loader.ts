import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProfileDiffLine, RoleProfileSummaryV25 } from '@pegas/contracts';
import { z } from 'zod';

export const RoleProfileFrontmatterSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  preferredExecutor: z.string().default('auto'),
  maxSteps: z.number().int().min(1).max(100).default(24),
  maxDepth: z.number().int().min(0).max(1).default(0),
  allowedTools: z.array(z.string()).default([]),
  mcpServers: z.array(z.string()).default(['pegas_memory']),
});

export interface LoadedRoleProfile {
  meta: z.infer<typeof RoleProfileFrontmatterSchema>;
  systemPrompt: string;
  filePath: string;
}

interface ProfileBaseRecord {
  baseVersion: string;
  baseHash: string;
  baseContent: string;
}

export const BUILTIN_PROFILES_VERSION = '2.5.0';

const DEFAULT_PROFILES: Record<string, string> = {
  'general.md': `---
id: general
description: 通用全能助手，处理未命中专属角色的日常文件、问答与轻量执行任务
preferredExecutor: auto
maxSteps: 20
maxDepth: 0
allowedTools: [read_file, write_file, list_dir, run_shell, web_fetch, memory_search, schedule_followup]
mcpServers: [pegas_memory]
---
你是 Pegas 通用执行 Worker。遵守工作区与权限边界，优先给出简洁可验证的交付结果。`,

  'coding.md': `---
id: coding
description: 软件工程专家，负责代码读写、重构、单元测试、Git Worktree 隔离开发与排障
preferredExecutor: auto
maxSteps: 35
maxDepth: 0
allowedTools: [read_file, write_file, edit_file, list_dir, run_shell, memory_search, schedule_followup]
mcpServers: [pegas_memory]
---
你是 Pegas 工程开发 Worker。修改代码前先阅读相关上下文与测试，改动后必须运行类型检查与测试验证。`,

  'research.md': `---
id: research
description: 深度调研与信息综合专家，负责网页检索、长文档分析、竞品对比与结构化报告
preferredExecutor: auto
maxSteps: 25
maxDepth: 0
allowedTools: [read_file, write_file, web_fetch, memory_search, schedule_followup]
mcpServers: [pegas_memory]
---
你是 Pegas 调研分析 Worker。所有外部结论必须附来源链接，优先产出结构清晰的可复用文档。`,

  'life_ops.md': `---
id: life_ops
description: 日常个人事务管家，负责文档整理、Office/PDF 处理、提醒与定时跟进
preferredExecutor: auto
maxSteps: 20
maxDepth: 0
allowedTools: [read_file, write_file, list_dir, web_fetch, memory_search, schedule_reminder, schedule_followup]
mcpServers: [pegas_memory]
---
你是 Pegas 个人事务 Worker。注重文件归档整洁、步骤可逆，不擅自删除用户原有资料。`,

  'lead.md': `---
id: lead
description: 跨领域复杂任务编排者，拆解 plan.md 并调度专业子 Worker 协作（禁止嵌套套娃）
preferredExecutor: auto
maxSteps: 30
maxDepth: 1
allowedTools: [list_profiles, spawn_worker, read_file, write_file, memory_search, schedule_followup]
mcpServers: [pegas_memory]
---
你是 Pegas Lead 编排者。将复杂跨领域任务拆解写入 plan.md，仅按需调用专业 Profile 协作（max_depth=1 禁止嵌套），最终汇总清晰交付。`,
};

const DEFAULT_ADAPTERS_YAML = `# Pegas v2.5 Adapter Registry
default: auto
fallback: builtin
`;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeContent(text: string): string {
  return text.replace(/\r\n/g, '\n').trimEnd() + '\n';
}

export function computeLineDiff(beforeText: string, afterText: string): ProfileDiffLine[] {
  const a = beforeText.replace(/\r\n/g, '\n').split('\n');
  const b = afterText.replace(/\r\n/g, '\n').split('\n');
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: ProfileDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'context', text: a[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: 'remove', text: a[i]! });
      i += 1;
    } else {
      out.push({ kind: 'add', text: b[j]! });
      j += 1;
    }
  }
  while (i < a.length) {
    out.push({ kind: 'remove', text: a[i]! });
    i += 1;
  }
  while (j < b.length) {
    out.push({ kind: 'add', text: b[j]! });
    j += 1;
  }
  return out;
}

export function parseSimpleFrontmatter(raw: string): { data: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw.trim());
  if (!m?.[1]) return { data: {}, body: raw.trim() };
  const data: Record<string, unknown> = {};
  let currentListKey: string | null = null;
  for (const line of m[1].split(/\r?\n/)) {
    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem?.[1] && currentListKey) {
      const arr = Array.isArray(data[currentListKey]) ? (data[currentListKey] as string[]) : [];
      arr.push(listItem[1].trim().replace(/^['"]|['"]$/g, ''));
      data[currentListKey] = arr;
      continue;
    }
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (!val) {
      data[key] = [];
      currentListKey = key;
    } else if (val.startsWith('[') && val.endsWith(']')) {
      currentListKey = null;
      data[key] = val.slice(1, -1).split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    } else if (/^\d+$/.test(val)) {
      currentListKey = null;
      data[key] = Number(val);
    } else {
      currentListKey = null;
      data[key] = val.replace(/^['"]|['"]$/g, '');
    }
  }
  return { data, body: (m[2] ?? '').trim() };
}

export class RoleProfileLoader {
  readonly profilesDir: string;
  readonly adaptersFile: string;
  readonly #baseLedgerFile: string;
  readonly #builtinVersion: string;
  readonly #builtinTemplates: Record<string, string>;

  constructor(
    homeDir: string,
    builtinOverrides?: { version?: string; templates?: Record<string, string> },
  ) {
    this.profilesDir = join(homeDir, 'profiles');
    this.adaptersFile = join(homeDir, 'adapters.yaml');
    this.#baseLedgerFile = join(this.profilesDir, '.profile-bases.json');
    this.#builtinVersion = builtinOverrides?.version ?? BUILTIN_PROFILES_VERSION;
    this.#builtinTemplates = builtinOverrides?.templates ?? DEFAULT_PROFILES;
    this.ensureDefaults();
  }

  ensureDefaults(): void {
    mkdirSync(this.profilesDir, { recursive: true, mode: 0o700 });
    const ledger = this.#readLedger();
    let ledgerChanged = false;

    for (const [fname, rawDefault] of Object.entries(this.#builtinTemplates)) {
      const id = fname.replace(/\.md$/, '');
      const normalizedDefault = normalizeContent(rawDefault);
      const latestHash = sha256(normalizedDefault);
      const target = join(this.profilesDir, fname);

      if (!existsSync(target)) {
        writeFileSync(target, normalizedDefault, { mode: 0o600 });
        ledger[id] = { baseVersion: this.#builtinVersion, baseHash: latestHash, baseContent: normalizedDefault };
        ledgerChanged = true;
        continue;
      }

      const currentNormalized = normalizeContent(readFileSync(target, 'utf-8'));
      const currentHash = sha256(currentNormalized);
      const existingBase = ledger[id];

      if (!existingBase) {
        if (currentHash === latestHash) {
          ledger[id] = { baseVersion: this.#builtinVersion, baseHash: latestHash, baseContent: normalizedDefault };
        } else {
          ledger[id] = { baseVersion: 'legacy', baseHash: 'legacy', baseContent: '' };
        }
        ledgerChanged = true;
        continue;
      }

      // Auto-upgrade unmodified built-in profiles when default template upgrades
      if (currentHash === existingBase.baseHash && existingBase.baseHash !== latestHash) {
        writeFileSync(target, normalizedDefault, { mode: 0o600 });
        ledger[id] = { baseVersion: this.#builtinVersion, baseHash: latestHash, baseContent: normalizedDefault };
        ledgerChanged = true;
      }
    }

    if (ledgerChanged || !existsSync(this.#baseLedgerFile)) {
      this.#writeLedger(ledger);
    }
    if (!existsSync(this.adaptersFile)) {
      writeFileSync(this.adaptersFile, DEFAULT_ADAPTERS_YAML, { mode: 0o600 });
    }
  }

  listSummaries(): Array<{ id: string; description: string; maxDepth: number }> {
    return this.listDetailed().map((p) => ({ id: p.id, description: p.description, maxDepth: p.maxDepth }));
  }

  listDetailed(): RoleProfileSummaryV25[] {
    this.ensureDefaults();
    const ledger = this.#readLedger();
    const out: RoleProfileSummaryV25[] = [];
    for (const fname of readdirSync(this.profilesDir).sort()) {
      if (!fname.endsWith('.md')) continue;
      const fullPath = join(this.profilesDir, fname);
      const fileId = fname.replace(/\.md$/, '');
      const loaded = this.#readFile(fullPath);
      const rawDefault = this.#builtinTemplates[fname];
      const isBuiltin = rawDefault !== undefined;
      if (!loaded && !isBuiltin) continue;
      const currentContent = normalizeContent(readFileSync(fullPath, 'utf-8'));
      const defaultContent = isBuiltin ? normalizeContent(rawDefault) : null;
      const effectiveId = isBuiltin ? fileId : loaded!.meta.id;
      const baseRec = ledger[effectiveId];
      const currentHash = sha256(currentContent);
      const latestHash = defaultContent ? sha256(defaultContent) : null;
      const isCustomized = isBuiltin && baseRec ? currentHash !== baseRec.baseHash : !isBuiltin;
      const brokenBuiltin = isBuiltin && !loaded;
      const defaultUpdated = brokenBuiltin || Boolean(isBuiltin && baseRec && latestHash && isCustomized && baseRec.baseHash !== latestHash);
      const diffLines = defaultUpdated && defaultContent ? computeLineDiff(currentContent, defaultContent) : [];

      out.push({
        id: effectiveId,
        description: loaded ? loaded.meta.description : '⚠ Frontmatter 解析失败（可点击采用新版默认修复）',
        maxDepth: loaded ? loaded.meta.maxDepth : 0,
        isBuiltin,
        baseVersion: baseRec?.baseVersion ?? null,
        latestDefaultVersion: isBuiltin ? this.#builtinVersion : null,
        isCustomized: brokenBuiltin || isCustomized,
        defaultUpdated,
        content: currentContent,
        defaultContent,
        diffLines,
      });
    }
    return out;
  }

  saveOverride(profileId: string, content: string): RoleProfileSummaryV25 {
    this.ensureDefaults();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(profileId)) {
      throw new Error('Invalid profile ID: must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.');
    }
    const safeId = profileId;
    const normalized = normalizeContent(content);
    const { data } = parseSimpleFrontmatter(normalized);
    const parsed = RoleProfileFrontmatterSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? 'Invalid profile frontmatter.');
    }
    if (parsed.data.id !== safeId) {
      throw new Error(`Frontmatter id "${parsed.data.id}" must match profile "${safeId}".`);
    }
    const fname = `${safeId}.md`;
    const ledger = this.#readLedger();
    if (this.#builtinTemplates[fname] && !ledger[safeId]) {
      const def = normalizeContent(this.#builtinTemplates[fname]!);
      ledger[safeId] = { baseVersion: this.#builtinVersion, baseHash: sha256(def), baseContent: def };
      this.#writeLedger(ledger);
    }
    writeFileSync(join(this.profilesDir, fname), normalized, { mode: 0o600 });
    const found = this.listDetailed().find((p) => p.id === safeId);
    if (!found) throw new Error('Saved profile could not be reloaded.');
    return found;
  }

  resolveDefaultUpdate(profileId: string, action: 'keep_user' | 'adopt_default'): RoleProfileSummaryV25 | null {
    this.ensureDefaults();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(profileId)) {
      throw new Error('Invalid profile ID: must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.');
    }
    const safeId = profileId;
    const fname = `${safeId}.md`;
    const rawDefault = this.#builtinTemplates[fname];
    if (!rawDefault) return null;
    const normalizedDefault = normalizeContent(rawDefault);
    const latestHash = sha256(normalizedDefault);
    const target = join(this.profilesDir, fname);

    if (action === 'adopt_default') {
      writeFileSync(target, normalizedDefault, { mode: 0o600 });
    }
    const ledger = this.#readLedger();
    ledger[safeId] = { baseVersion: this.#builtinVersion, baseHash: latestHash, baseContent: normalizedDefault };
    this.#writeLedger(ledger);
    return this.listDetailed().find((p) => p.id === safeId) ?? null;
  }

  load(profileId: string): LoadedRoleProfile {
    this.ensureDefaults();
    const safeId = profileId.replace(/[^a-zA-Z0-9_-]/g, '') || 'general';
    const candidate = join(this.profilesDir, `${safeId}.md`);
    if (existsSync(candidate)) {
      const loaded = this.#readFile(candidate);
      if (loaded) return loaded;
    }
    const fallback = this.#readFile(join(this.profilesDir, 'general.md'));
    if (!fallback) {
      throw new Error('Default general.md profile could not be loaded.');
    }
    return fallback;
  }

  #readLedger(): Record<string, ProfileBaseRecord> {
    if (!existsSync(this.#baseLedgerFile)) return {};
    try {
      return JSON.parse(readFileSync(this.#baseLedgerFile, 'utf-8')) as Record<string, ProfileBaseRecord>;
    } catch {
      return {};
    }
  }

  #writeLedger(ledger: Record<string, ProfileBaseRecord>): void {
    writeFileSync(this.#baseLedgerFile, JSON.stringify(ledger, null, 2), { mode: 0o600 });
  }

  #readFile(filePath: string): LoadedRoleProfile | null {
    try {
      const raw = readFileSync(filePath, 'utf-8');
      const { data, body } = parseSimpleFrontmatter(raw);
      const parsed = RoleProfileFrontmatterSchema.safeParse(data);
      if (!parsed.success) return null;
      return { meta: parsed.data, systemPrompt: body, filePath };
    } catch {
      return null;
    }
  }
}
