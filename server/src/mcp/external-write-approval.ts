import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import type { DecisionContext, Task } from '@pegas/contracts';
import { hasApprovalBidiControls, verifyApprovalLock } from '../domain/approval-lock.js';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import { recordWorkerApproval } from '../executor/run-approval.js';
import type { ApprovalRecord, OpsRepository } from '../storage/repositories/ops-repo.js';
import { browserFormForTool, externalMcpServerDigest, loadExternalMcpRegistry, type ExternalMcpServer } from './external-mcp-registry.js';
import type { ExternalMcpManager } from './external-mcp-manager.js';
import { browserFormArgs } from './playwright-form-config.js';
import type { BrowserFormProof } from './playwright-form-submit.js';

const prefix = 'mcp-write:';
const masker = new PrivacyMasker();
const requestKey = (id: string) => `approval.mcp_write.${id}`;
export const externalWriteTicketKey = (runId: string) => `approval.mcp_write_ticket.${runId}`;
export const externalWriteReviewKey = (taskId: string) => `task.mcp_write_review.${taskId}`;
export const isExternalWriteApproval = (id: string) => id.startsWith(prefix);
export const externalWriteReviewMessage = '外部操作结果待核对。请到目标服务确认实际结果。Pegas 不会自动重发。';

export interface ExternalWriteTicket {
  approvalId: string;
  state: 'ready' | 'claimed' | 'applied' | 'not_executed' | 'unknown';
  receipt?: { tool: string; result: string };
  continuationStarted?: true;
}

export interface ConfirmedExternalWrite { receipt: NonNullable<ExternalWriteTicket['receipt']>; beginContinuation: () => void }

export function readExternalWriteReceipt(ops: OpsRepository | undefined, runId: string) {
  const ticket = ops?.getKv<ExternalWriteTicket>(externalWriteTicketKey(runId));
  if (ticket?.state === 'applied' && ticket.receipt) return { runId, ...ticket.receipt };
}

export interface ExternalWriteReview { runId: string; tool: string; destination: string }

export function externalWriteNeedsReview(ops: OpsRepository, taskId: string, runId: string) {
  return ops.getKv<ExternalWriteReview>(externalWriteReviewKey(taskId))?.runId === runId;
}

interface WriteRequest {
  taskId: string;
  projectId: string | null;
  parentRunId: string;
  profile: string;
  serverId: string;
  serverDigest: string;
  destination: string;
  executable?: { path: string; identity: string };
  browser?: { page: string; account: string; proof: BrowserFormProof };
  tool: string;
  args: Record<string, unknown>;
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const effectKey = (turnId: string, { serverId, serverDigest, tool, args }: WriteRequest) =>
  `approval.mcp_write_effect.${turnId}.${digest({ serverId, serverDigest, tool, args })}`;
const changed = () => new HttpError(409, 'external_write_changed', '外部写操作、登记或权限已变化。请核对后重新发起。');

function normalize(value: unknown, depth = 0): unknown {
  if (depth > 24) throw new HttpError(413, 'external_write_depth', '请简化外部操作参数的嵌套层级。');
  if (typeof value === 'number' && !Number.isFinite(value)) throw new HttpError(400, 'external_write_invalid_number', '外部操作参数包含无效数值。');
  if (Array.isArray(value)) return value.map((item) => normalize(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : Number(a > b)).map(([key, item]) => {
      if (key === '__proto__') throw new HttpError(400, 'external_write_invalid_key', '外部操作参数包含不支持的键。');
      return [key, normalize(item, depth + 1)];
    }));
  }
  return value;
}

export function registeredExternalWrite(server: ExternalMcpServer, tool: string): boolean {
  if (!server.config.writeRequiresApproval || !server.config.writeTools.includes(tool) || server.config.readTools.includes(tool)) return false;
  if (server.transport.kind === 'playwright_profile') return server.config.builtin === true && Boolean(browserFormForTool(server, tool));
  return (server.transport.kind === 'stdio' || server.transport.kind === 'streamable_http') && server.config.exclusiveResource === 'none';
}

function destination(server: ExternalMcpServer): string {
  if (server.transport.kind === 'stdio') return JSON.stringify([server.transport.command, ...server.transport.args]);
  if (server.transport.kind === 'streamable_http') return server.transport.url.href;
  throw changed();
}

function executable(server: ExternalMcpServer): WriteRequest['executable'] {
  if (server.transport.kind !== 'stdio') return;
  try {
    const path = realpathSync(server.transport.command);
    const entry = statSync(path, { bigint: true });
    if (entry.isFile()) return { path, identity: `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}` };
  } catch {
    // A moved or inaccessible executable cannot use the approval.
  }
  throw changed();
}

function payload(request: WriteRequest): string {
  const qualifiedTool = `${request.serverId}__${request.tool}`;
  return JSON.stringify({
    decisionContext: {
      background: request.browser ? '当前事项申请用现有 Pegas 登录会话提交已登记的浏览器表单。' : '当前事项申请通过已登记的 MCP 服务执行一次外部操作。',
      decision: request.browser ? `核对并提交表单 ${request.tool.slice('submit_'.length)}` : `核对并执行 ${qualifiedTool}`,
      impact: '操作可能改变目标服务。附理由拒绝后按理由继续事项。',
      rawDetail: `${request.browser ? `表单页面 ${request.browser.page}\n账号 ${request.browser.account}\n` : ''}目标 ${request.destination}\n工具 ${qualifiedTool}\n参数\n${JSON.stringify(request.args, null, 2)}`,
      riskLevel: 'high',
      options: ['批准执行', '附理由拒绝', '中止事项'],
    } satisfies DecisionContext,
    operationDigest: digest(request),
  });
}

function loadRequest(ops: OpsRepository, approval: ApprovalRecord, task: Task) {
  const request = ops.getKv<WriteRequest>(requestKey(approval.id));
  if (request?.taskId !== task.id || request.projectId !== task.projectId || request.parentRunId !== approval.runId
      || request.profile !== task.workerProfile) throw changed();
  const preview = payload(request);
  if (!verifyApprovalLock(ops, approval, { candidate: { payloadPreview: preview } }).ok) throw changed();
  return { request, preview };
}

export function bindExternalWriteTicket(ops: OpsRepository, approval: ApprovalRecord, task: Task, runId: string) {
  if (hasApprovalBidiControls(loadRequest(ops, approval, task).preview)) throw changed();
  ops.setKv(externalWriteTicketKey(runId), { approvalId: approval.id, state: 'ready' } satisfies ExternalWriteTicket);
}

export function skipExternalWrite(ops: OpsRepository, approval: ApprovalRecord, task: Task, turnId: string) {
  // A reasoned rejection identifies the requested operation without authorizing its dispatch.
  ops.setKv(effectKey(turnId, loadRequest(ops, approval, task).request), 'declined');
}

export function externalWriteControl(deps: Parameters<typeof recordWorkerApproval>[0], task: Task, runId: string,
  homeDir: string, mayWrite: () => boolean, stop: (failure?: string) => void) {
  const { ops, tasks } = deps;
  const ticketKey = externalWriteTicketKey(runId);
  const reviewKey = externalWriteReviewKey(task.id);
  const currentRun = () => {
    const current = tasks.getTask(task.id);
    const run = tasks.getRun(runId);
    if (!current || current.activeRunId !== runId || current.status !== 'running' || current.projectId !== task.projectId
        || current.workerProfile !== task.workerProfile || run?.taskId !== task.id || run.status !== 'running') throw changed();
    return { current, run };
  };
  const authorize = (request: WriteRequest) => {
    if (!mayWrite() || ops.getKv(reviewKey)) throw changed();
    const registry = loadExternalMcpRegistry(homeDir);
    const server = registry.servers.get(request.serverId);
    if (!server || !registry.profiles.get(request.profile)?.has(server.id) || externalMcpServerDigest(server) !== request.serverDigest
        || !registeredExternalWrite(server, request.tool) || JSON.stringify(executable(server)) !== JSON.stringify(request.executable)) throw changed();
    return server.transport.kind === 'stdio' && request.executable
      ? { ...server, transport: { ...server.transport, command: request.executable.path } } : server;
  };
  return {
    resuming: Boolean(ops.getKv(ticketKey)),
    mayWrite: () => mayWrite() && !ops.getKv(reviewKey),
    request(server: ExternalMcpServer, tool: string, args: Record<string, unknown>, browserProof?: BrowserFormProof) {
      const { run } = currentRun();
      if (ops.getKv(reviewKey)) return { ok: false, message: externalWriteReviewMessage };
      const launch = executable(server);
      const form = browserFormForTool(server, tool);
      if (Boolean(form) !== Boolean(browserProof)) throw changed();
      const request: WriteRequest = {
        taskId: task.id, projectId: task.projectId, parentRunId: runId, profile: task.workerProfile,
        serverId: server.id, serverDigest: externalMcpServerDigest(server), tool, executable: launch,
        destination: form?.action ?? (server.transport.kind === 'stdio' && launch ? JSON.stringify([launch.path, ...server.transport.args]) : destination(server)),
        ...(form && browserProof ? { browser: { page: form.page, account: form.accountLabel, proof: browserProof } } : {}),
        args: form ? browserFormArgs(form, args) : normalize(args) as Record<string, unknown>,
      };
      authorize(request);
      const prior = ops.getKv<string>(effectKey(run.turnId ?? runId, request));
      if (prior) return { ok: false, message: prior === 'declined' ? '用户已拒绝这次操作。请按理由继续。' : '本轮已处理该操作。请使用已记录的回执。' };
      const preview = payload(request);
      if (Buffer.byteLength(preview) > 12_000 || masker.mask(preview) !== preview
          || hasApprovalBidiControls(preview)) {
        throw new HttpError(413, 'external_write_preview_invalid', '请移除敏感值并简化参数，让审批完整展示本次外部操作。');
      }
      const approvalId = prefix + randomUUID();
      try {
        recordWorkerApproval(deps, task, runId, {
          type: 'approval_needed', approvalId, actionKind: 'external_send', summary: `外部工具 ${server.id}__${tool} 需要批准。`, payloadPreview: preview,
        }, [], { persist: () => ops.setKv(requestKey(approvalId), request), afterCommit: stop });
      } catch (error) {
        stop('无法保存外部操作审批，操作未执行。');
        throw error;
      }
      return { ok: true, parked: true as const, message: '外部操作等待用户审批。' };
    },
    async resume(manager: ExternalMcpManager, signal: AbortSignal, assertRunning: () => void,
      markTainted: (source: { serverId: string; tool: string }) => void): Promise<ConfirmedExternalWrite> {
      const ticket = ops.getKv<ExternalWriteTicket>(ticketKey);
      if (!ticket) throw changed();
      const verify = () => {
        signal.throwIfAborted();
        assertRunning();
        const { current, run } = currentRun();
        const approval = ops.getApproval(ticket.approvalId);
        if (approval?.status !== 'approved' || approval.consumedByRunId !== runId || run.parentRunId !== approval.runId) throw changed();
        return { ...loadRequest(ops, approval, current), turnId: run.turnId ?? runId };
      };
      const confirmed = (receipt: ConfirmedExternalWrite['receipt']) => ({ receipt, beginContinuation: () => ops.inTransaction(() => {
        verify();
        const current = ops.getKv<ExternalWriteTicket>(ticketKey);
        if (current?.state !== 'applied' || current.continuationStarted || digest(current.receipt ?? null) !== digest(receipt)) throw changed();
        ops.setKv(ticketKey, { ...current, continuationStarted: true });
      }) });
      const { request, preview, turnId } = verify();
      if (ticket.state === 'applied' && ticket.receipt !== undefined && !ticket.continuationStarted) return confirmed(ticket.receipt);
      if (ticket.state !== 'ready') throw new HttpError(409, 'external_write_unavailable', externalWriteReviewMessage);
      if (hasApprovalBidiControls(preview)) throw changed();
      const server = authorize(request);
      const onceKey = effectKey(turnId, request);
      let claimed = false;
      let receipt: ConfirmedExternalWrite['receipt'] | undefined;
      const assertCurrent = () => {
        const live = verify();
        if (hasApprovalBidiControls(live.preview)) throw changed();
        authorize(live.request);
      };
      const claim = () => {
        ops.inTransaction(() => {
          const latest = ops.getKv<ExternalWriteTicket>(ticketKey);
          if (latest?.state !== 'ready' || latest.approvalId !== ticket.approvalId || ops.getKv(onceKey)) throw changed();
          ops.setKv(ticketKey, { ...ticket, state: 'claimed' });
          ops.setKv(reviewKey, { runId, tool: `${request.serverId}__${request.tool}`, destination: request.destination } satisfies ExternalWriteReview);
          ops.setKv(onceKey, runId);
        });
        claimed = true;
      };
      const complete = (content: string) => {
        if (!claimed || receipt) throw changed();
        const result = { tool: `${request.serverId}__${request.tool}`, result: masker.mask(content).slice(0, 6000) };
        ops.inTransaction(() => {
          const latest = ops.getKv<ExternalWriteTicket>(ticketKey);
          if (latest?.state !== 'claimed' || latest.approvalId !== ticket.approvalId
              || !externalWriteNeedsReview(ops, task.id, runId)) throw changed();
          ops.setKv(ticketKey, { ...ticket, state: 'applied', receipt: result });
          markTainted({ serverId: request.serverId, tool: request.tool });
          ops.deleteKv(reviewKey);
          ops.appendAudit({ taskId: task.id, runId, entryType: 'mcp_write_applied', summary: `已执行获批的外部操作 ${request.serverId}__${request.tool}`,
            detail: { approvalId: ticket.approvalId } });
        });
        receipt = result;
      };
      const form = browserFormForTool(server, request.tool);
      if (Boolean(form) !== Boolean(request.browser)) throw changed();
      if (form && request.browser) {
        try {
          await manager.submitBrowserForm(runId, form, browserFormArgs(form, request.args), request.browser.proof, signal, assertCurrent, claim, complete);
        } catch {
          if (receipt) throw new HttpError(409, 'browser_form_close_unconfirmed', '目标服务已接受提交。请查看回执，并确认 Pegas 浏览器已退出。');
        }
      } else {
        const outcome = await manager.call(runId, server, request.tool, request.args, signal, assertCurrent, undefined, undefined, claim);
        if (outcome.ok) complete(outcome.content);
      }
      if (!claimed) {
        ops.inTransaction(() => {
          if (ops.getKv<ExternalWriteTicket>(ticketKey)?.state === 'ready') ops.setKv(ticketKey, { ...ticket, state: 'not_executed' });
        });
        throw new HttpError(409, 'external_write_not_executed', form
          ? '表单未提交。请核对登录状态、页面和权限后重新申请。' : '外部服务未收到操作。请核对登记及权限后重新申请。');
      }
      if (!receipt) {
        ops.inTransaction(() => {
          ops.setKv(ticketKey, { ...ticket, state: 'unknown' });
          ops.appendAudit({ taskId: task.id, runId, entryType: 'mcp_write_unknown', summary: externalWriteReviewMessage,
            detail: { approvalId: ticket.approvalId, tool: `${request.serverId}__${request.tool}` } });
        });
        throw new HttpError(409, 'external_write_unknown', externalWriteReviewMessage);
      }
      signal.throwIfAborted();
      assertRunning();
      return confirmed(receipt);
    },
  };
}

export type ExternalWriteControl = ReturnType<typeof externalWriteControl>;
