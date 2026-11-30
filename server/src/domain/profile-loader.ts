import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

const DEFAULT_ADAPTERS_YAML = `# Pegas v2.3 Adapter Registry
default: auto
fallback: builtin
`;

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

  constructor(homeDir: string) {
    this.profilesDir = join(homeDir, 'profiles');
    this.adaptersFile = join(homeDir, 'adapters.yaml');
    this.ensureDefaults();
  }

  ensureDefaults(): void {
    mkdirSync(this.profilesDir, { recursive: true, mode: 0o700 });
    for (const [fname, content] of Object.entries(DEFAULT_PROFILES)) {
      const target = join(this.profilesDir, fname);
      if (!existsSync(target)) {
        writeFileSync(target, content + '\n', { mode: 0o600 });
      }
    }
    if (!existsSync(this.adaptersFile)) {
      writeFileSync(this.adaptersFile, DEFAULT_ADAPTERS_YAML, { mode: 0o600 });
    }
  }

  listSummaries(): Array<{ id: string; description: string; maxDepth: number }> {
    this.ensureDefaults();
    const out: Array<{ id: string; description: string; maxDepth: number }> = [];
    for (const fname of readdirSync(this.profilesDir).sort()) {
      if (!fname.endsWith('.md')) continue;
      const loaded = this.#readFile(join(this.profilesDir, fname));
      if (loaded) {
        out.push({ id: loaded.meta.id, description: loaded.meta.description, maxDepth: loaded.meta.maxDepth });
      }
    }
    return out;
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
