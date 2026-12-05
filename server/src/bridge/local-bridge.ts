import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { BridgeHandbackInputSchema, ScheduleFollowUpToolInputSchema, WorkerQuestionSchema, type BridgeHandbackInput, type WorkerQuestion } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import type { MemoryRepository } from '../storage/repositories/memory-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import { AttachmentToolSession, type AttachmentToolScope } from './attachment-tools.js';
import type { ExternalMcpManager } from '../mcp/external-mcp-manager.js';
import type { ExternalMcpRegistry } from '../mcp/external-mcp-registry.js';
import { ExternalMcpRun, type ExternalMcpRunScope } from '../mcp/external-mcp-run.js';
import { WorkspaceToolSession, type WorkspaceToolScope } from './workspace-tools.js';
import { capabilityDigest, requireDesktopControl } from './desktop-capability.js';

type AskClarification = (input: WorkerQuestion) => { ok: true; parked: true; message: string };
type BrowserSetupAction = 'open' | 'finish';
type EmergencyAction = 'stop' | 'resume' | 'status';

interface RunCapability {
  runId: string;
  projectId: string | null;
  taskId: string | null;
  secret: string;
  filePath: string;
  requireLiveRun: boolean;
  workspaceTools?: WorkspaceToolSession;
  attachmentTools?: AttachmentToolSession;
  externalMcp?: ExternalMcpRun;
  askClarification?: AskClarification;
}

export interface LocalBridgeHandlers {
  onSteeringEvidence?: (body: unknown, scope: { taskId: string; runId: string }) => unknown;
  onHandback?: (input: BridgeHandbackInput, runId: string) => Promise<unknown>;
  onScheduleFollowUp?: (input: { taskId: string | null; delaySeconds: number; prompt: string; priority: 'urgent' | 'normal' | 'digest' | 'silent' }, runId: string) => unknown;
}

const MAX_BRIDGE_BODY_BYTES = 1024 * 1024;

export function isStaleSocketError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ECONNREFUSED' || code === 'ENOENT';
}

function probeExistingSocket(socketPath: string): Promise<'active' | 'stale' | NodeJS.ErrnoException> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      const timeoutErr = new Error(`Timed out probing Local Bridge socket: ${socketPath}`) as NodeJS.ErrnoException;
      timeoutErr.code = 'ETIMEDOUT';
      resolve(timeoutErr);
    }, 1500);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve('active');
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(isStaleSocketError(err) ? 'stale' : err);
    });
  });
}

export class LocalBridgeServer {
  #server: Server | null = null;
  readonly #caps = new Map<string, RunCapability>();
  readonly #steerQueues = new Map<string, string[]>();
  #handlers: LocalBridgeHandlers = {};
  #externalMcp?: { manager: ExternalMcpManager; registry: ExternalMcpRegistry; currentRegistry?: () => ExternalMcpRegistry };
  #browserSetup?: { digest: Buffer; run: (action: BrowserSetupAction) => Promise<void> };
  #emergencyControl?: { digest: Buffer; run: (action: EmergencyAction, signal: AbortSignal) => unknown };
  #toolsPaused = false;
  constructor(
    private readonly socketPath: string,
    private readonly tmpDir: string,
    private memories?: MemoryRepository,
    private tasks?: TaskRepository,
    handlers?: LocalBridgeHandlers,
  ) {
    if (handlers) this.#handlers = handlers;
  }

  setRepositories(memories: MemoryRepository, tasks: TaskRepository): void {
    this.memories = memories;
    this.tasks = tasks;
  }

  setHandlers(handlers: LocalBridgeHandlers): void {
    this.#handlers = { ...this.#handlers, ...handlers };
  }

  setExternalMcp(manager: ExternalMcpManager, registry: ExternalMcpRegistry, currentRegistry?: () => ExternalMcpRegistry) {
    this.#externalMcp = { manager, registry, currentRegistry };
  }

  setBrowserSetup(key: string, run: (action: BrowserSetupAction) => Promise<void>) {
    this.#browserSetup = { digest: capabilityDigest(key), run };
  }

  setEmergencyControl(key: string, run: (action: EmergencyAction, signal: AbortSignal) => unknown) {
    this.#emergencyControl = { digest: capabilityDigest(key), run };
  }

  get toolsPaused() { return this.#toolsPaused; }
  pauseForEmergencyStop() {
    this.#toolsPaused = true;
    this.#externalMcp?.manager.pauseForEmergencyStop();
  }

  stopForEmergency() { return this.#externalMcp?.manager.stopForEmergency(); }
  emergencyProcessGroups() { return this.#externalMcp?.manager.processGroups() ?? []; }
  confirmStoppedForRecovery() { return this.#externalMcp?.manager.confirmStoppedForRecovery(); }
  resumeAfterEmergencyStop() {
    this.#externalMcp?.manager.resumeAfterEmergencyStop();
    this.#toolsPaused = false;
  }
  createExternalMcpRun(scope: ExternalMcpRunScope) {
    if (!this.#externalMcp) return;
    const run = new ExternalMcpRun(this.#externalMcp.manager, this.#externalMcp.registry, scope, this.#externalMcp.currentRegistry);
    if (run.available) return run;
  }

  stopExternalMcp(runId: string | null | undefined, strict = false) {
    if (!runId || !this.#externalMcp) return;
    const { manager } = this.#externalMcp;
    for (const cap of this.#caps.values()) if (cap.runId === runId) cap.externalMcp?.close();
    if (!manager.hasRun(runId)) return;
    return manager.closeRun(runId).then((outcomes) => {
      if (outcomes.some((result) => result.status === 'rejected')) {
        if (strict) throw new Error('Could not confirm that an external MCP process stopped.');
        console.warn('Could not confirm that an external MCP process stopped.');
      }
    });
  }

  getExternalMcpReceipt(runId: string, callId: string) {
    return [...this.#caps.values()].find((cap) => cap.runId === runId)?.externalMcp?.receipt(callId);
  }

  enqueueSteer(taskId: string, instruction: string): void {
    const list = this.#steerQueues.get(taskId) ?? [];
    list.push(instruction);
    this.#steerQueues.set(taskId, list);
  }

  pollSteers(taskId: string): string[] {
    const list = this.#steerQueues.get(taskId) ?? [];
    this.#steerQueues.delete(taskId);
    return list;
  }

  issueCapability(
    runId: string,
    projectId: string | null,
    taskId: string | null = null,
    options?: { requireLiveRun?: boolean; workspaceTools?: WorkspaceToolScope; attachmentTools?: AttachmentToolScope; externalMcp?: ExternalMcpRun; askClarification?: AskClarification },
  ): string {
    const secret = randomBytes(24).toString('hex');
    const filePath = join(this.tmpDir, `cap-${runId}.json`);
    writeFileSync(filePath, JSON.stringify({ socketPath: this.socketPath, runId, taskId, secret }), { mode: 0o600 });
    this.#caps.set(secret, {
      runId, projectId, taskId, secret, filePath, requireLiveRun: Boolean(options?.requireLiveRun || options?.workspaceTools || options?.attachmentTools || options?.externalMcp),
      askClarification: options?.askClarification,
      externalMcp: options?.externalMcp,
      attachmentTools: options?.attachmentTools ? new AttachmentToolSession(options.attachmentTools) : undefined,
      workspaceTools: options?.workspaceTools ? new WorkspaceToolSession(options.workspaceTools) : undefined,
    });
    return filePath;
  }

  getWorkspaceToolReceipt(runId: string, callId: string) {
    for (const cap of this.#caps.values()) {
      if (cap.runId === runId) return cap.workspaceTools?.receipt(callId);
    }
  }

  getAttachmentToolReceipt(runId: string, callId: string) {
    for (const cap of this.#caps.values()) {
      if (cap.runId === runId) return cap.attachmentTools?.receipt(callId);
    }
  }

  revokeCapability(runId: string): void {
    const affectedTaskIds = new Set<string>();
    for (const [secret, cap] of this.#caps.entries()) {
      if (cap.runId === runId) {
        this.#caps.delete(secret);
        cap.externalMcp?.close();
        if (cap.taskId) affectedTaskIds.add(cap.taskId);
        try {
          unlinkSync(cap.filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn(`Could not remove revoked Run capability file ${runId}.`);
          }
        }
      }
    }
    for (const taskId of affectedTaskIds) {
      if ([...this.#caps.values()].some((cap) => cap.taskId === taskId)) continue;
      try {
        const task = this.tasks?.getTask(taskId);
        const replacing = task?.activeRunId && task.activeRunId !== runId
          && (task.status === 'running' || task.status === 'queued');
        if (!replacing) this.#steerQueues.delete(taskId);
      } catch {
        // A store failure must not interrupt revocation or discard a replacement Run's pending instructions.
      }
    }
  }

  async #prepareUnixSocket(): Promise<void> {
    mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    const existing = lstatSync(this.socketPath, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isSocket()) throw new Error(`Local Bridge path is not a socket: ${this.socketPath}`);
      const state = await probeExistingSocket(this.socketPath);
      if (state === 'active') {
        throw new Error(`Pegas service already owns Local Bridge socket: ${this.socketPath}`);
      }
      if (state !== 'stale') {
        throw new Error(`Cannot safely verify Local Bridge socket (${state.code ?? 'UNKNOWN'}): ${this.socketPath}`);
      }
      const current = lstatSync(this.socketPath, { throwIfNoEntry: false });
      if (current) {
        if (current.dev !== existing.dev || current.ino !== existing.ino || !current.isSocket()) {
          throw new Error(`Local Bridge socket changed during startup: ${this.socketPath}`);
        }
        unlinkSync(this.socketPath);
      }
    }
  }

  async start(): Promise<void> {
    if (process.platform !== 'win32') await this.#prepareUnixSocket();
    this.#server = createServer(async (req, res) => {
      try {
        const emergencyAction = req.url === '/bridge/emergency/stop' ? 'stop' : req.url === '/bridge/emergency/resume' ? 'resume'
          : req.url === '/bridge/emergency/status' ? 'status' : undefined;
        if (req.method === 'POST' && emergencyAction) {
          const control = requireDesktopControl(this.#emergencyControl, req.headers['x-pegas-browser-setup']);
          const connection = new AbortController();
          res.once('close', () => { if (!res.writableEnded) connection.abort(); });
          const state = await control.run(emergencyAction, connection.signal);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state));
          return;
        }
        const browserAction = req.url === '/bridge/browser-profile/open' ? 'open'
          : req.url === '/bridge/browser-profile/finish' ? 'finish' : undefined;
        if (req.method === 'POST' && browserAction) {
          const setup = requireDesktopControl(this.#browserSetup, req.headers['x-pegas-browser-setup']);
          if (this.#toolsPaused && browserAction === 'open') throw new HttpError(409, 'execution_paused', 'Pegas 已暂停执行。');
          await setup.run(browserAction);
          res.writeHead(204).end();
          return;
        }
        const secret = String(req.headers['x-pegas-cap'] ?? '');
        const cap = this.#caps.get(secret);
        if (!cap) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        if (this.#toolsPaused) throw new HttpError(409, 'execution_paused', 'Pegas 已暂停执行。');
        const { memories, tasks } = this;
        if (!memories || !tasks) {
          res.writeHead(503).end();
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          total += (chunk as Buffer).length;
          if (total > MAX_BRIDGE_BODY_BYTES) {
            res.writeHead(413, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'payload_too_large' }));
            req.destroy();
            return;
          }
          chunks.push(chunk as Buffer);
        }
        let body: Record<string, unknown> = {};
        if (chunks.length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid_json' }));
              return;
            }
            body = parsed as Record<string, unknown>;
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_json' }));
            return;
          }
        }
        if (this.#caps.get(secret) !== cap) throw new HttpError(401, 'unauthorized', 'Run capability was revoked.');
        if (this.#toolsPaused) throw new HttpError(409, 'execution_paused', 'Pegas 已暂停执行。');
        const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
        const pollingSteer = req.method === 'GET' && parsedUrl.pathname === '/bridge/poll-steer';
        const task = cap.taskId ? tasks.getTask(cap.taskId) : null;
        if ((!pollingSteer || cap.requireLiveRun) && cap.taskId && task?.projectId !== cap.projectId) {
          throw new HttpError(403, 'forbidden_project_scope', 'Run capability no longer matches the project.');
        }
        const requireCurrentRun = () => {
          if (task?.activeRunId !== cap.runId || task.status !== 'running') {
            throw new HttpError(409, 'run_changed', 'Run capability no longer owns this task.');
          }
          if (cap.requireLiveRun) {
            const run = tasks.getRun(cap.runId);
            if (run?.taskId !== task.id || run.status !== 'running') {
              throw new HttpError(409, 'run_changed', 'Run capability no longer owns this task.');
            }
          }
        };
        if (cap.requireLiveRun) requireCurrentRun();

        const mcpTool = parsedUrl.pathname === '/bridge/mcp/find-tools' ? 'find_tools'
          : parsedUrl.pathname === '/bridge/mcp/call-tool' ? 'call_tool' : undefined;
        if (req.method === 'POST' && mcpTool) {
          if (body.tool !== mcpTool) throw new HttpError(400, 'invalid_external_mcp_input', 'Tool and route do not match.');
          const session = cap.externalMcp;
          if (!session || !cap.taskId) throw new HttpError(403, 'external_tools_unavailable', 'This Run has no external tool access.');
          const taskId = cap.taskId;
          const live = () => {
            if (this.#toolsPaused) throw new HttpError(409, 'execution_paused', 'Pegas 已暂停执行。');
            const current = tasks.getTask(taskId);
            const run = tasks.getRun(cap.runId);
            if (this.#caps.get(secret) !== cap || current?.activeRunId !== cap.runId
                || current.projectId !== cap.projectId || current.status !== 'running'
                || run?.taskId !== current.id || run.status !== 'running') {
              throw new HttpError(409, 'run_changed', 'Run capability no longer owns this task.');
            }
          };
          const disconnected = new AbortController();
          res.once('close', () => { if (!res.writableEnded) disconnected.abort(); });
          const result = await session.run(body, live, disconnected.signal);
          if (!result.parked) live();
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
          return;
        }

        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/steering-evidence') {
          if (!cap.requireLiveRun || !cap.taskId || !this.#handlers.onSteeringEvidence) {
            throw new HttpError(403, 'steering_evidence_unavailable', 'This Run cannot report steering evidence.');
          }
          const result = this.#handlers.onSteeringEvidence(body, { taskId: cap.taskId, runId: cap.runId });
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
          return;
        }
        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/attachment') {
          if (!cap.attachmentTools) throw new HttpError(403, 'attachment_not_granted', 'This Run has no attachment access.');
          const result = cap.attachmentTools.run(body);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
          return;
        }
        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/ask-clarification') {
          if (!cap.requireLiveRun || !cap.taskId || !cap.askClarification) {
            throw new HttpError(403, 'clarification_unavailable', 'This Run cannot ask the user for clarification.');
          }
          const input = WorkerQuestionSchema.safeParse(body);
          if (!input.success) throw new HttpError(400, 'invalid_worker_question', 'Provide one question and its reason (600 characters each).');
          const result = cap.askClarification(input.data);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
          return;
        }
        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/workspace') {
          if (!cap.workspaceTools) throw new HttpError(403, 'workspace_tools_unavailable', 'This Run has no workspace tools.');
          const result = cap.workspaceTools.run(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(result));
          return;
        }
        if (cap.requireLiveRun && ['/bridge/handback', '/bridge/schedule-followup', '/bridge/search-memory', '/bridge/search-tasks'].includes(parsedUrl.pathname)) {
          throw new HttpError(403, 'candidate_operation_unavailable', 'This operation requires a separate Pegas control.');
        }

        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/search-memory') {
          const items = memories.searchActive(String(body.query ?? ''), cap.projectId, 5);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ items }));
          return;
        }
        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/search-tasks') {
          const items = tasks.listCompletedTasksByProject(cap.projectId, cap.taskId, 20);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ items }));
          return;
        }
        if (pollingSteer) {
          const targetTaskId = parsedUrl.searchParams.get('taskId') ?? cap.taskId ?? '';
          if (!cap.taskId || targetTaskId !== cap.taskId) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'forbidden_task_scope' }));
            return;
          }
          requireCurrentRun();
          const items = this.pollSteers(cap.taskId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ items }));
          return;
        }
        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/schedule-followup') {
          const parsed = ScheduleFollowUpToolInputSchema.safeParse(body);
          if (!parsed.success) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid follow-up input' }));
            return;
          }
          const targetTaskId = parsed.data.taskId ?? cap.taskId;
          if (!cap.taskId || targetTaskId !== cap.taskId) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'forbidden_task_scope' }));
            return;
          }
          requireCurrentRun();
          const input = { ...parsed.data, taskId: cap.taskId };
          const result = this.#handlers.onScheduleFollowUp?.(input, cap.runId) ?? { scheduled: false };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (req.method === 'POST' && parsedUrl.pathname === '/bridge/handback') {
          const parsed = BridgeHandbackInputSchema.safeParse(body);
          if (!parsed.success) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid handback payload' }));
            return;
          }
          const targetTaskId = parsed.data.taskId;
          if (!cap.taskId || targetTaskId !== cap.taskId) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'forbidden_task_scope' }));
            return;
          }
          requireCurrentRun();
          if (!this.#handlers.onHandback) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'handback_handler_unavailable' }));
            return;
          }
          const result = await this.#handlers.onHandback(parsed.data, cap.runId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(err instanceof HttpError ? err.statusCode : 500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            error: err instanceof HttpError ? err.code : 'bridge_error',
            message: err instanceof HttpError ? err.message : 'Local Bridge request failed.',
          }));
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      const server = this.#server!;
      const onError = (err: Error) => reject(err);
      server.once('error', onError);
      server.listen(this.socketPath, () => {
        server.off('error', onError);
        resolve();
      });
    });
    if (process.platform === 'win32') return;
    try {
      chmodSync(this.socketPath, 0o600);
    } catch {
      // Best effort on platforms that ignore chmod on sockets
    }
  }

  async close(): Promise<void> {
    this.#browserSetup = undefined;
    this.#emergencyControl = undefined;
    for (const cap of this.#caps.values()) {
      cap.externalMcp?.close();
      if (existsSync(cap.filePath)) unlinkSync(cap.filePath);
    }
    this.#caps.clear();
    this.#steerQueues.clear();
    const server = this.#server;
    this.#server = null;
    const closingMcp = this.#externalMcp?.manager.close();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await closingMcp;
  }
}
