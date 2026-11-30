import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LocalMcpHub } from '../mcp/mcp-hub.js';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function sendJsonRpc(res: ServerResponse, id: string | number | null, result?: unknown, error?: { code: number; message: string }): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify(
      error
        ? { jsonrpc: '2.0', id: id ?? null, error }
        : { jsonrpc: '2.0', id: id ?? null, result },
    ),
  );
}

export async function handleMcpHubHttp(
  req: IncomingMessage,
  res: ServerResponse,
  runId: string,
  body: unknown,
  mcpHub: LocalMcpHub,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJsonRpc(res, null, undefined, { code: -32600, message: 'Streamable HTTP MCP requires POST.' });
    return;
  }
  const rpc = (body ?? {}) as JsonRpcRequest;
  const id = rpc.id ?? null;

  if (rpc.method === 'initialize') {
    sendJsonRpc(res, id, {
      protocolVersion: '2025-03-26',
      serverInfo: { name: 'pegas-mcp-hub', version: '2.3.0' },
      capabilities: { tools: {} },
      instructions: mcpHub.buildCapabilityInstructions(),
    });
    return;
  }

  if (rpc.method === 'tools/list') {
    const tools = mcpHub.listToolsForRun({ profile: 'general', supportsNativeToolSearch: false });
    sendJsonRpc(res, id, { tools });
    return;
  }

  if (rpc.method === 'tools/call') {
    const params = rpc.params ?? {};
    const name = String(params.name ?? '');
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    if (!name) {
      sendJsonRpc(res, id, undefined, { code: -32602, message: 'Tool name is required.' });
      return;
    }
    const result = await mcpHub.invokeTool(runId, name, args);
    sendJsonRpc(res, id, {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      isError: !result.ok,
    });
    return;
  }

  sendJsonRpc(res, id, undefined, { code: -32601, message: `Unsupported MCP method: ${String(rpc.method ?? '')}` });
}

export async function handleTeamBusHttp(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  teamBus: { listTools: () => unknown[]; invokeTool: (name: string, args: Record<string, unknown>) => { ok: boolean; data?: unknown; error?: string } },
): Promise<void> {
  if (req.method !== 'POST') {
    sendJsonRpc(res, null, undefined, { code: -32600, message: 'Streamable HTTP MCP requires POST.' });
    return;
  }
  const rpc = (body ?? {}) as JsonRpcRequest;
  const id = rpc.id ?? null;

  if (rpc.method === 'tools/list') {
    sendJsonRpc(res, id, { tools: teamBus.listTools() });
    return;
  }
  if (rpc.method === 'tools/call') {
    const params = rpc.params ?? {};
    const name = String(params.name ?? '');
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const result = teamBus.invokeTool(name, args);
    sendJsonRpc(res, id, {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      isError: !result.ok,
    });
    return;
  }
  sendJsonRpc(res, id, undefined, { code: -32601, message: `Unsupported Team Bus method: ${String(rpc.method ?? '')}` });
}
