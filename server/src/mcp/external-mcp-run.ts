import { z } from 'zod';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import type { ExternalMcpManager } from './external-mcp-manager.js';
import type { ExternalMcpRegistry } from './external-mcp-registry.js';
import { cuaDescriptions } from './cua-policy.js';
import { cuaReviewMessage } from './cua-receipt.js';

export const taskExternalTaintKey = (taskId: string) => `task.external_taint.${taskId}`;
export type ExternalMcpTaint = { serverId: string; tool: string };
export type ExternalMcpToolName = 'find_tools' | 'call_tool';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const input = z.discriminatedUnion('tool', [
  z.object({ callId: id, tool: z.literal('find_tools'), args: z.object({ query: z.string().trim().max(160) }).strict() }).strict(),
  z.object({
    callId: id, tool: z.literal('call_tool'),
    args: z.object({ name: z.string().max(200), arguments: z.record(z.unknown()).default({}) }).strict(),
  }).strict(),
]);

const failure = (message: string) => ({ ok: false, message });
const masker = new PrivacyMasker();

export interface ExternalMcpRunScope {
  runId: string;
  taskId?: string;
  profile: string;
  reserve: () => void;
  mayControlCua?: () => boolean;
  assertRunning: () => void;
  markTainted: (source: ExternalMcpTaint) => void;
}

export interface ExternalMcpReceipt {
  toolName: ExternalMcpToolName;
  argsPreview: string;
  ok: boolean;
  outputPreview: string;
}

type Outcome = { ok: boolean; message?: string; data?: unknown };

export class ExternalMcpRun {
  readonly #abort = new AbortController();
  readonly #calls = new Map<string, { fingerprint: string; result: Promise<Outcome>; receipt?: ExternalMcpReceipt }>();
  readonly #names: Map<string, { serverId: string; tool: string; description: string }>;

  constructor(private readonly manager: ExternalMcpManager, private readonly registry: ExternalMcpRegistry, private readonly scope: ExternalMcpRunScope) {
    const allowed = registry.profiles.get(scope.profile) ?? new Set();
    this.#names = new Map([...allowed].flatMap((serverId) => {
      const server = registry.servers.get(serverId);
      if (!server
          || (server.transport.kind === 'cua' && server.config.writeRequiresApproval)
          || (server.config.exclusiveResource !== 'none' && server.transport.kind !== 'playwright_profile' && server.transport.kind !== 'cua')) return [];
      const authorized = server.config.readTools.filter(tool => !server.config.writeTools.includes(tool));
      if (server.transport.kind === 'cua' && scope.mayControlCua?.()) authorized.push(...server.config.writeTools);
      return authorized.map(tool => [
        `${serverId}__${tool}`, { serverId, tool, description: masker.mask(
          (server.transport.kind === 'cua' ? cuaDescriptions[tool] ?? server.config.description : server.config.description).slice(0, 240)) },
      ] as const);
    }));
  }

  get available() { return this.#names.size > 0; }

  receipt(id: string) { return this.#calls.get(id)?.receipt; }

  close() {
    this.#abort.abort();
    void this.manager.closeRun(this.scope.runId);
  }

  async run(body: unknown, requireCurrent: () => void, connection: AbortSignal): Promise<Outcome> {
    const live = () => {
      if (this.#abort.signal.aborted) throw new HttpError(409, 'run_changed', 'External tools for this Run have stopped.');
      requireCurrent();
      this.scope.assertRunning();
    };
    const parsed = input.safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'invalid_external_mcp_input', 'Use the registered external MCP tool name.');
    const { callId, tool, args } = parsed.data;
    live();
    const fingerprint = JSON.stringify([tool, args]);
    if (fingerprint.length > 64 * 1024) throw new HttpError(413, 'external_mcp_input_too_large', 'External tool arguments exceeded the limit.');
    const previous = this.#calls.get(callId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new HttpError(409, 'external_mcp_call_changed', 'The tool call already has a different input.');
      const replay = await previous.result;
      live();
      return replay;
    }

    this.scope.reserve();
    const result = Promise.resolve().then(async () => {
      if (parsed.data.tool === 'find_tools') {
        const q = parsed.data.args.query.toLowerCase();
        const data = [...this.#names].filter(([name, item]) => name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
          .slice(0, 12).map(([name, item]) => ({ name, description: item.description }));
        return { ok: true, data };
      }

      const requested = parsed.data.args;
      const match = this.#names.get(requested.name);
      const server = match && this.registry.servers.get(match.serverId);
      if (!match || !server) return failure('External tool is not authorized for this Run.');
      const output = await this.manager.call(this.scope.runId, server, match.tool, requested.arguments,
        AbortSignal.any([this.#abort.signal, connection]), live, this.scope.mayControlCua, this.scope.taskId);
      live();
      if (!output.ok) {
        if (output.state === 'browser_install_required') return failure('Install the Pegas browser runtime locally, then retry.');
        if (output.state === 'browser_profile_busy') return failure('The Pegas browser profile is busy. Finish the desktop login or wait for its current Run to stop.');
        if (output.state === 'browser_profile_unreadable') return failure('Could not read the signed-in page. Check your login in the Pegas desktop browser.');
        if (output.state === 'cua_busy') return failure('The local desktop is reserved by another Run or its previous session has not been confirmed stopped.');
        if (output.state === 'cua_app_bound') return failure('This Run owns one authorized desktop application. Use a separate task to switch applications.');
        if (output.state === 'cua_unavailable') return failure('CuaDriver is unavailable. Check the installed driver and its permissions in local desktop settings.');
        if (output.state === 'cua_review') return failure(cuaReviewMessage);
        if (output.state === 'cua_stale') return failure('The Calculator window changed before the button could be pressed. Observe it again.');
        return failure(output.state === 'unknown' ? 'External tool result is unknown. Check its state before trying again.' : 'External tool is unavailable.');
      }
      this.scope.markTainted({ serverId: match.serverId, tool: match.tool });
      return { ok: true, data: { text: masker.mask(output.content), taintsRun: true, risk: output.risk ?? 'read' } };
    }).then(outcome => {
      live();
      const entry = this.#calls.get(callId);
      const localUi = parsed.data.tool === 'call_tool' && parsed.data.args.name === 'pegas-cua__press_calculator_button';
      if (entry) entry.receipt = { toolName: tool, argsPreview: '', ok: outcome.ok,
        outputPreview: outcome.ok ? (localUi ? '已向本机计算器发送操作。' : '已执行只读外部工具。') : '未获得外部工具结果。' };
      return outcome;
    });
    this.#calls.set(callId, { fingerprint, result });
    return result;
  }
}
