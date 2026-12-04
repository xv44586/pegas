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
  it('allows packaged web/dist file URLs and blocks sibling directory bypass in isAllowedNavigationUrl', () => {
    const fakeRoot = createTempDir('pegas-desktop-nav-');
    const allowedWebDist = path.join(fakeRoot, 'web', 'dist');
    const evilSiblingDir = path.join(fakeRoot, 'web', 'dist-evil');
    const trustedOrigins = new Set(['http://127.0.0.1:4311', 'http://localhost:4311']);

    const validIndexUrl = pathToFileURL(path.join(allowedWebDist, 'index.html')).href;
    const validNestedAssetUrl = pathToFileURL(path.join(allowedWebDist, 'assets', 'app.html')).href;
    const evilSiblingUrl = pathToFileURL(path.join(evilSiblingDir, 'index.html')).href;
    const traversalUrl = `${pathToFileURL(allowedWebDist).href}/../dist-evil/index.html`;

    expect(isAllowedNavigationUrl(validIndexUrl, trustedOrigins, allowedWebDist)).toBe(true);
    expect(isAllowedNavigationUrl(validNestedAssetUrl, trustedOrigins, allowedWebDist)).toBe(true);
    expect(isAllowedNavigationUrl(evilSiblingUrl, trustedOrigins, allowedWebDist)).toBe(false);
    expect(isAllowedNavigationUrl(traversalUrl, trustedOrigins, allowedWebDist)).toBe(false);

    expect(isAllowedNavigationUrl('http://127.0.0.1:4311/chat', trustedOrigins, allowedWebDist)).toBe(true);
    expect(isAllowedNavigationUrl('https://evil.example/phish', trustedOrigins, allowedWebDist)).toBe(false);
    expect(isAllowedNavigationUrl(undefined, trustedOrigins, allowedWebDist)).toBe(false);
    expect(isAllowedNavigationUrl('not-a-valid-url', trustedOrigins, allowedWebDist)).toBe(false);
  });

  it('enforces sandbox: true, will-navigate, CSP dedup, IPC senderFrame checks, permission handler, single-instance exit(0), and zero explicit any in desktop/src/main.ts', () => {
    const mainSrc = readFileSync(path.join(REPO_ROOT, 'desktop', 'src', 'main.ts'), 'utf-8');
    expect(mainSrc).toContain('sandbox: true');
    expect(mainSrc).toContain('preload.cjs');
    expect(mainSrc).toContain("on('will-navigate'");
    expect(mainSrc).toContain('Content-Security-Policy');
    expect(mainSrc).toContain("headerName.toLowerCase() === 'content-security-policy'");
    expect(mainSrc).toContain('event.senderFrame?.url');
    expect(mainSrc).toContain('setPermissionRequestHandler');
    expect(mainSrc).toContain('app.exit(0)');
    expect(mainSrc).toContain('app.isPackaged');
    expect(mainSrc).toContain('resourcesPath');

    const anyResult = noExplicitAnyRule.count(mainSrc);
    expect(anyResult.count, `Found explicit any on lines: ${anyResult.lines.join(', ')}`).toBe(0);
    const suppressResult = noTsSuppressRule.count(mainSrc);
    expect(suppressResult.count).toBe(0);
  });

  it('removes createRequire and process.env reads from desktop/src/preload.ts and uses controlled IPC', () => {
    const preloadSrc = readFileSync(path.join(REPO_ROOT, 'desktop', 'src', 'preload.ts'), 'utf-8');
    expect(preloadSrc).not.toContain('createRequire');
    expect(preloadSrc).not.toContain('process.env');
    expect(preloadSrc).toContain("ipcRenderer.invoke('pegas:get-config')");
    expect(preloadSrc).toContain('removeListener');
    expect(noExplicitAnyRule.count(preloadSrc).count).toBe(0);

    const desktopPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'desktop', 'package.json'), 'utf-8')) as {
      build?: { extraResources?: Array<{ from?: string; to?: string }> };
    };
    const extraResources = desktopPkg.build?.extraResources ?? [];
    expect(extraResources.some((entry) => entry.from?.includes('server/dist'))).toBe(true);
  });
});
