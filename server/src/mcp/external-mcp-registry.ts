import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { parse } from 'yaml';
import { McpServerConfigSchema, type McpServerConfig } from '@pegas/contracts';
import { playwrightPageUrl } from './playwright-page-policy.js';
import { normalizeCuaConfig, type CuaConfig } from './cua-policy.js';
import { browserForms, type RegisteredBrowserForm } from './playwright-form-config.js';

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const toolName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const registryLimit = 256 * 1024;

export interface ExternalMcpServer {
  id: string;
  transport: { kind: 'stdio'; command: string; args: string[] } | { kind: 'streamable_http'; url: URL }
    | { kind: 'playwright'; pages: string[] } | { kind: 'playwright_profile'; pages: string[]; forms?: RegisteredBrowserForm[] }
    | { kind: 'cua'; config: CuaConfig };
  config: McpServerConfig;
}

function record(input: unknown): Record<string, unknown> | undefined {
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
}

export interface ExternalMcpRegistry {
  servers: Map<string, ExternalMcpServer>;
  profiles: Map<string, Set<string>>;
}

export const externalMcpServerDigest = (server: ExternalMcpServer) => createHash('sha256').update(JSON.stringify(server)).digest('hex');
export const browserFormForTool = (server: ExternalMcpServer, tool: string) =>
  server.transport.kind === 'playwright_profile' ? server.transport.forms?.find(form => tool === `submit_${form.id}`) : undefined;

const emptyRegistry = (): ExternalMcpRegistry => ({ servers: new Map(), profiles: new Map() });

export function parseExternalMcpRegistry(source: string): ExternalMcpRegistry {
  const root = record(parse(source, { maxAliasCount: 0 }));
  const { servers, profiles } = emptyRegistry();
  if (root?.version !== 3) return { servers, profiles };

  for (const [id, raw] of Object.entries(record(root.mcpServers) ?? {}).slice(0, 32)) {
    const parsed = McpServerConfigSchema.safeParse(raw);
    if (!identifier.test(id) || id.includes('__') || id === 'pegas-cua' || !parsed.success) continue;
    const config = parsed.data;
    if (config.builtin || config.idleTimeoutSec < 1 || config.idleTimeoutSec > 3600
        || config.readTools.length + config.writeTools.length > 128
        || ![...config.readTools, ...config.writeTools].every(name => toolName.test(name))) continue;
    if (config.transport === 'stdio' && config.command && isAbsolute(config.command) && config.args.length <= 64
        && !/^cua-driver(?:\.exe)?$/i.test(basename(config.command))) {
      servers.set(id, { id, config, transport: { kind: 'stdio', command: config.command, args: config.args } });
    }
    if (config.transport === 'streamable_http' && config.url) {
      try {
        const url = new URL(config.url);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if (!url.username && !url.password && !url.hash && (url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
          servers.set(id, { id, config, transport: { kind: 'streamable_http', url } });
        }
      } catch {
        // A malformed server entry does not disable the other servers.
      }
    }
  }
  const cua = normalizeCuaConfig(root.cua);
  if (cua) {
    const id = 'pegas-cua';
    servers.set(id, { id, transport: { kind: 'cua', config: cua }, config: McpServerConfigSchema.parse({
      builtin: true, transport: 'stdio', taintsRun: true, exclusiveResource: 'cua',
      readTools: ['observe_window'], writeTools: [...(cua.calculatorButtons ? ['press_calculator_button'] : []), ...(cua.allowActions ? ['perform_action'] : [])],
      description: 'Inspect an authorized macOS application using CuaDriver. Prefer dedicated tools or the browser for web tasks.',
    }) });
  }
  const browserConfig = record(root.playwright);
  for (const [key, id, kind, description] of [
    ['pages', 'pegas-playwright', 'playwright', 'Read public page text using the isolated browser. Takes {url} for an authorized HTTPS page.'],
    ['signedInPages', 'pegas-browser-profile', 'playwright_profile', 'Read an authorized HTTPS page using the login established in the Pegas desktop browser. Takes {url}.'],
  ] as const) {
    const configuredPages = browserConfig?.[key];
    const pages = Array.isArray(configuredPages) && configuredPages.length <= 32
      ? configuredPages.map(value => typeof value === 'string' ? playwrightPageUrl(value)?.href : undefined) : [];
    const registeredPages = pages.every(value => value !== undefined) ? [...new Set(pages)] : [];
    const forms = kind === 'playwright_profile' ? browserForms(browserConfig?.forms) : [];
    if (registeredPages.length || forms.length) {
      servers.set(id, {
        id, transport: kind === 'playwright_profile' ? { kind, pages: registeredPages, forms } : { kind, pages: registeredPages },
        config: McpServerConfigSchema.parse({
          builtin: true, transport: 'stdio', taintsRun: true, defaultRisk: 'read', readTools: registeredPages.length ? ['read_page'] : [],
          writeTools: forms.map(form => `submit_${form.id}`), writeRequiresApproval: Boolean(forms.length),
          exclusiveResource: kind === 'playwright_profile' ? 'browser_profile' : 'none', description,
        }),
      });
    }
  }
  for (const [profile, config] of Object.entries(record(root.profiles) ?? {}).slice(0, 64)) {
    const mcp = record(config)?.mcp;
    if (Array.isArray(mcp)) profiles.set(profile, new Set(mcp.filter((id): id is string => typeof id === 'string' && servers.has(id))));
  }
  return { servers, profiles };
}

export function loadExternalMcpRegistry(homeDir: string) {
  try {
    const fd = openSync(join(homeDir, 'registry.yaml'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > registryLimit || info.mode & 0o022
          || (process.getuid && info.uid !== process.getuid())) return emptyRegistry();
      const buffer = Buffer.alloc(registryLimit + 1);
      let count = 0;
      for (let length; (length = readSync(fd, buffer, count, buffer.length - count, null)) > 0; ) {
        count += length;
        if (count > registryLimit) return emptyRegistry();
      }
      return parseExternalMcpRegistry(buffer.subarray(0, count).toString('utf8'));
    } finally { closeSync(fd); }
  } catch {
    // External MCP is optional. A missing or invalid registry leaves other features available.
    return emptyRegistry();
  }
}
