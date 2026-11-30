import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RegistryConfig, WorkerProfileId } from '@pegas/contracts';
import type { SearchAndUsageService } from '../domain/search-and-usage.js';
import type { MemoryRepository } from '../storage/repositories/memory-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

export interface McpToolDef {
  name: string;
  server: string;
  description: string;
  eager: boolean;
  inputSchema: Record<string, unknown>;
}

const BUILTIN_MEMORY_TOOLS: McpToolDef[] = [
  { name: 'memory_search', server: 'pegas_memory', description: 'Read-only FTS5 search over active memories (max 6 recalls/run).', eager: true, inputSchema: { type: 'object', properties: { query: { type: 'string' }, projectId: { type: 'string' } }, required: ['query'] } },
  { name: 'memory_read', server: 'pegas_memory', description: 'Read active memory entries by IDs.', eager: true, inputSchema: { type: 'object', properties: { memoryIds: { type: 'array', items: { type: 'string' } } }, required: ['memoryIds'] } },
  { name: 'session_search', server: 'pegas_memory', description: 'Read-only FTS5 search over historical timeline messages.', eager: true, inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'search_tasks', server: 'pegas_memory', description: 'Search historical and active tasks/artifacts.', eager: true, inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
];

const FOLD_META_TOOLS: McpToolDef[] = [
  { name: 'find_tools', server: 'pegas_hub', description: 'Discover external MCP tools by keyword without inflating top-level tools[].', eager: true, inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'call_tool', server: 'pegas_hub', description: 'Invoke a discovered external MCP tool by <server>__<tool> name.', eager: true, inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] } },
];

export class LocalMcpHub {
  readonly #recallCounts = new Map<string, number>();
  readonly #externalTools: McpToolDef[] = [];
  readonly #externalHandlers = new Map<string, (args: Record<string, unknown>) => Promise<{ ok: boolean; content: string }>>();

  constructor(
    private readonly homeDir: string,
    private readonly memories: MemoryRepository,
    private readonly tasks: TaskRepository,
    private readonly searchService?: SearchAndUsageService,
    private readonly registry: RegistryConfig = { version: 1, mcpServers: {}, profiles: {} },
  ) {}

  registerExternalTools(tools: McpToolDef[]): void {
    this.#externalTools.push(...tools);
  }

  registerExternalHandler(
    toolName: string,
    handler: (args: Record<string, unknown>) => Promise<{ ok: boolean; content: string }>,
  ): void {
    this.#externalHandlers.set(toolName, handler);
  }

  // Zero-LLM capability directory card (<= 2,000 chars) cached to ~/.pegas/mcp-hub-cards.json
  buildCapabilityInstructions(): string {
    const servers = Object.entries(this.registry.mcpServers).map(
      ([id, cfg]) => `- ${id} (${cfg.mode}, ${cfg.alwaysEager ? 'eager' : 'lazy'}): ${cfg.description || cfg.command || cfg.url || 'MCP server'}`,
    );
    const card = [
      'Pegas MCP Hub Directory (read-only Memory MCP always available; use find_tools + call_tool for folded external tools):',
      '- pegas_memory (builtin, eager): memory_search, memory_read, session_search, search_tasks',
      ...servers,
    ].join('\n').slice(0, 2000);
    try {
      writeFileSync(join(this.homeDir, 'mcp-hub-cards.json'), JSON.stringify({ updatedAt: new Date().toISOString(), instructions: card }, null, 2));
    } catch {
      // Ignore cache write errors in read-only test environments
    }
    return card;
  }

  // Progressive folding: if external tools > 10 and target core lacks native tool search, fold into static find_tools + call_tool
  listToolsForRun(params: { profile: WorkerProfileId; supportsNativeToolSearch: boolean }): McpToolDef[] {
    const allowedServers = new Set(this.registry.profiles[params.profile]?.mcp ?? []);
    const matchedExternal = allowedServers.size > 0
      ? this.#externalTools.filter((t) => allowedServers.has(t.server))
      : this.#externalTools;

    const eagerExternal = matchedExternal.filter((t) => t.eager);
    const lazyExternal = matchedExternal.filter((t) => !t.eager);

    if (!params.supportsNativeToolSearch && lazyExternal.length > 10) {
      return [...BUILTIN_MEMORY_TOOLS, ...eagerExternal, ...FOLD_META_TOOLS];
    }
    return [...BUILTIN_MEMORY_TOOLS, ...matchedExternal];
  }

  async invokeTool(runId: string, toolName: string, args: Record<string, unknown>): Promise<{ ok: boolean; content: string }> {
    if (toolName === 'find_tools') {
      const q = String(args.query ?? '').toLowerCase().trim();
      const hits = this.#externalTools.filter((t) => !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)).slice(0, 12);
      return { ok: true, content: JSON.stringify(hits) };
    }

    if (toolName === 'call_tool') {
      const target = String(args.name ?? '').trim();
      const innerArgs = (args.arguments && typeof args.arguments === 'object' ? args.arguments : {}) as Record<string, unknown>;
      if (!target) return { ok: false, content: 'call_tool requires non-empty "name".' };
      const handler = this.#externalHandlers.get(target);
      if (handler) return handler(innerArgs);
      const registered = this.#externalTools.find((t) => t.name === target);
      if (!registered) return { ok: false, content: `External tool "${target}" is not registered in LocalMcpHub.` };
      return { ok: false, content: `External tool "${target}" on server "${registered.server}" has no live transport handler attached.` };
    }

    if (toolName === 'memory_search' || toolName === 'memory_read' || toolName === 'session_search' || toolName === 'search_tasks') {
      const count = this.#recallCounts.get(runId) ?? 0;
      if (count >= 6) {
        return { ok: false, content: 'Recall budget exhausted: max 6 read-only memory recalls per Run.' };
      }
      this.#recallCounts.set(runId, count + 1);

      if (toolName === 'memory_search') {
        const hits = this.memories.searchActive(String(args.query ?? ''), typeof args.projectId === 'string' ? args.projectId : null, 5);
        return { ok: true, content: JSON.stringify(hits.map((h) => ({ id: h.id, category: h.category, sourceType: h.sourceType, content: h.content }))).slice(0, 3000) };
      }
      if (toolName === 'memory_read') {
        const ids = Array.isArray(args.memoryIds) ? args.memoryIds.map(String) : [];
        const hits = this.memories.getByIds(ids);
        return { ok: true, content: JSON.stringify(hits).slice(0, 3000) };
      }
      if (toolName === 'session_search') {
        const hits = this.searchService?.searchHistory(String(args.query ?? ''), 8) ?? [];
        return { ok: true, content: JSON.stringify(hits).slice(0, 3000) };
      }
      const taskHits = this.tasks.listTasks(20).filter((t) => t.title.includes(String(args.query ?? '')) || t.intent.includes(String(args.query ?? '')));
      return { ok: true, content: JSON.stringify(taskHits.slice(0, 8)).slice(0, 3000) };
    }

    return { ok: false, content: `Tool "${toolName}" is not registered in LocalMcpHub.` };
  }
}
