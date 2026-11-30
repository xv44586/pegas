import type { IncomingMessage, ServerResponse } from 'node:http';
import { ScheduleFollowUpToolInputSchema } from '@pegas/contracts';
import type { RoleProfileLoader } from '../domain/profile-loader.js';
import type { LocalMcpHub } from '../mcp/mcp-hub.js';
import { EphemeralTeamBus } from '../mcp/team-bus-mcp.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { DeskRunner } from '../domain/desk-runner.js';
import type { DeskWatcher } from '../domain/desk-watcher.js';
import type { DeskRepository } from '../storage/repositories/desk-repo.js';
import { handleMcpHubHttp, handleTeamBusHttp } from './mcp-http.js';
import { tryHandleDeskRoutes } from './routes-desk.js';

export interface V23RouteDeps {
  alwaysOn?: AlwaysOnRepository;
  profiles?: RoleProfileLoader;
  mcpHub?: LocalMcpHub;
  artifactsDir?: string;
  deskRepo?: DeskRepository;
  deskWatcher?: DeskWatcher;
  deskRunner?: DeskRunner;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
}

const TEAM_BUS_TOOLS = [
  { name: 'team_list_tasks', description: 'List shared tasks in ephemeral run team bus.' },
  { name: 'team_claim_task', description: 'Claim an open team task by taskId and member.' },
  { name: 'team_complete_task', description: 'Mark a claimed team task done with result.' },
  { name: 'team_send_message', description: 'Send a team inbox message (max 3 review rounds).' },
  { name: 'team_read_inbox', description: 'Read inbox messages for a team member.' },
];

export async function tryHandleV23Routes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: V23RouteDeps,
): Promise<boolean> {
  // Streamable HTTP MCP Hub: POST /mcp/hub/:runId
  const mcpMatch = /^\/mcp\/hub\/([^/]+)$/.exec(url.pathname);
  if (mcpMatch?.[1] && deps.mcpHub) {
    const body = req.method === 'POST' ? await deps.readJson(req) : null;
    await handleMcpHubHttp(req, res, mcpMatch[1], body, deps.mcpHub);
    return true;
  }

  // Streamable HTTP Ephemeral Team Bus: POST /mcp/team/:runId
  const teamMatch = /^\/mcp\/team\/([^/]+)$/.exec(url.pathname);
  if (teamMatch?.[1] && deps.artifactsDir) {
    const runId = teamMatch[1];
    const taskId = url.searchParams.get('taskId') ?? runId;
    const bus = new EphemeralTeamBus(deps.artifactsDir, taskId, runId);
    const body = req.method === 'POST' ? await deps.readJson(req) : null;
    await handleTeamBusHttp(req, res, body, {
      listTools: () => TEAM_BUS_TOOLS,
      invokeTool: (name, args) => {
        if (name === 'team_list_tasks') return { ok: true, data: bus.listTasks() };
        if (name === 'team_claim_task') {
          const r = bus.claimTask(String(args.taskId ?? ''), String(args.member ?? 'worker'));
          return r.ok ? { ok: true, data: r.task } : { ok: false, error: r.reason };
        }
        if (name === 'team_complete_task') {
          const ok = bus.completeTask(String(args.taskId ?? ''), String(args.result ?? ''));
          return ok ? { ok: true } : { ok: false, error: 'Task not found' };
        }
        if (name === 'team_send_message') {
          const r = bus.sendMessage({
            from: String(args.from ?? 'lead'),
            to: String(args.to ?? 'worker'),
            round: Number(args.round ?? 1),
            text: String(args.text ?? ''),
          });
          return r.ok ? { ok: true } : { ok: false, error: r.reason };
        }
        if (name === 'team_read_inbox') return { ok: true, data: bus.readInbox(String(args.member ?? 'worker')) };
        return { ok: false, error: `Unknown team tool: ${name}` };
      },
    });
    return true;
  }

  // List file-based Role Profiles (~/.pegas/profiles/*.md)
  if (req.method === 'GET' && url.pathname === '/v1/profiles' && deps.profiles) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ profiles: deps.profiles.listSummaries() }));
    return true;
  }

  // Schedule an agent follow-up timer (kind = 'follow_up')
  if (req.method === 'POST' && url.pathname === '/v1/followups' && deps.alwaysOn) {
    const raw = await deps.readJson(req);
    const parsed = ScheduleFollowUpToolInputSchema.safeParse(raw);
    if (!parsed.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid follow-up input.' }));
      return true;
    }
    const created = deps.alwaysOn.scheduleFollowUp(parsed.data);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ followUp: created }));
    return true;
  }

  // Past Messages digest (for anti-repeat verification)
  if (req.method === 'GET' && url.pathname === '/v1/outbox/past' && deps.alwaysOn) {
    const taskId = url.searchParams.get('taskId');
    const items = deps.alwaysOn.listPastMessageDigests(15, taskId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items }));
    return true;
  }

  if (await tryHandleDeskRoutes(req, res, url, { deskRepo: deps.deskRepo, deskWatcher: deps.deskWatcher, deskRunner: deps.deskRunner, readJson: deps.readJson })) {
    return true;
  }

  return false;
}
