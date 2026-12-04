import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isAllowedNavigationUrl } from '../desktop/src/shell-helpers.js';
import noExplicitAnyRule from '../scripts/checks/ratchets/no-explicit-any.mjs';
import noTsSuppressRule from '../scripts/checks/ratchets/no-ts-suppress.mjs';

const REPO_ROOT = process.cwd();
const UPGRADE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'pegas-upgrade.mjs');

const tempDirs: string[] = [];
const servers: Server[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeRepo(version = '2.7.3'): string {
  const dir = createTempDir('pegas-upgrade-repo-');
  mkdirSync(path.join(dir, 'packages'), { recursive: true });
  mkdirSync(path.join(dir, 'server'), { recursive: true });
  mkdirSync(path.join(dir, 'web'), { recursive: true });
  mkdirSync(path.join(dir, 'desktop'), { recursive: true });
  writeFileSync(path.join(dir, 'desktop', 'package.json'), JSON.stringify({ name: '@pegas/desktop', version }, null, 2));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pegas-v2', version }, null, 2));
  writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n  - 'server'\n  - 'web'\n  - 'desktop'\n");
  writeFileSync(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  return dir;
}

async function startMockServer(
  handler: (url: string, method: string, auth: string | undefined) => { status: number; body: Record<string, unknown> },
): Promise<{ baseUrl: string; server: Server }> {
  const server = createServer((req, res) => {
    const result = handler(req.url ?? '/', req.method ?? 'GET', req.headers.authorization);
    res.writeHead(result.status, {
      'content-type': 'application/json',
      connection: 'close',
    });
    res.end(JSON.stringify(result.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock HTTP server');
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server };
}

function runUpgrade(opts: {
  cwd: string;
  home: string;
  baseUrl: string;
  token?: string;
  args?: string[];
  extraEnv?: Record<string, string>;
}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PEGAS_HOME: opts.home,
    PEGAS_BASE_URL: opts.baseUrl,
    PEGAS_SKIP_BUILD: '1',
    PEGAS_RELEASE_SHA: 'abc1234',
    PEGAS_HEALTHZ_ATTEMPTS: '2',
    PEGAS_HEALTHZ_INTERVAL_MS: '20',
    ...opts.extraEnv,
  };
  if (opts.token !== undefined) {
    env.PEGAS_API_TOKEN = opts.token;
  } else {
    delete env.PEGAS_API_TOKEN;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [UPGRADE_SCRIPT, ...(opts.args ?? [])], {
      cwd: opts.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf-8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

function symlinkExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('P0-6 & P0-20 Electron desktop security hardening & ratchets coverage', () => {
  it('extends no-explicit-any ratchet to desktop/src and covers type alias, union, and intersection any', () => {
    expect(noExplicitAnyRule.include).toContain('desktop/src/**/*.ts');
    expect(noTsSuppressRule.include).toContain('desktop/src/**/*.ts');

    const sample = [
      'type Loose = any;',
      'type UnionLoose = string | any;',
      'type IntersectLoose = { a: number } & any;',
    ].join('\n');
    const hit = noExplicitAnyRule.count(sample);
    expect(hit.count).toBe(3);
    expect(hit.lines).toEqual([1, 2, 3]);
  });
});
