import { execFile, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { startGatedCua } from './cua-launch.js';
import { cuaOfflineEnv, ManagedMcpStdio } from './managed-stdio.js';
import { processGroupExists } from '../executor/process-group.js';

const exec = promisify(execFile);
const minMinorVersion = 67;
const installedApp = '/Applications/CuaDriver.app';
const signingRequirement = '-R=identifier "com.trycua.driver" and anchor apple generic and certificate leaf[subject.OU] = "YCK386LBJ7"';
const env = { PATH: '/usr/bin:/bin', ...cuaOfflineEnv };

/** Validate CuaDriver >= 0.67.0 within the approved 0.x protocol line. */
export function isSupportedCuaDriverVersion(version: string): boolean {
  const match = /^0\.(\d+)\.(\d+)$/.exec(version.trim());
  return match !== null && Number(match[1]) >= minMinorVersion;
}

/** Parse `cua-driver --version` output and return the version if compatible with >= 0.67.0 (0.x). */
export function parseCuaDriverCliVersion(output: string): string | undefined {
  const match = /^cua-driver (0\.(\d+)\.(\d+))$/.exec(output.trim());
  if (!match || Number(match[2]) < minMinorVersion) return undefined;
  return match[1];
}

const identity = z.object({
  driver_version: z.string().refine(isSupportedCuaDriverVersion, 'Unsupported CuaDriver version.'),
  pid: z.number().int().min(2),
  embedded: z.literal(false),
});
const configuration = z.object({ permission_mode: z.literal('bounded'), capability_manifest_valid: z.literal(true),
  capability_manifest_approved_at_startup: z.literal(true),
  capability_manifest: z.object({ sha256: z.string() }) });
const envelope = z.object({ ok: z.literal(true), result: z.unknown().optional() });

async function command(binary: string, args: string[], signal?: AbortSignal) {
  return (await exec(binary, args, { env: { ...env, HOME: homedir() }, signal, timeout: 1_800,
    encoding: 'utf8', maxBuffer: 32_768 })).stdout;
}

const runningApplications = `
ObjC.import('AppKit');
function run(argv) {
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier($(argv[0]));
  const results = [];
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i);
    if (!app.terminated) {
      results.push({ pid: Number(app.processIdentifier), bundleId: ObjC.unwrap(app.bundleIdentifier),
        executable: ObjC.unwrap(app.executableURL.path) });
    }
  }
  return JSON.stringify(results);
}
`;
const appIdentities = z.array(z.object({ pid: z.number().int().min(2), bundleId: z.string(), executable: z.string() })).max(128);
const calculatorExecutable = '/System/Applications/Calculator.app/Contents/MacOS/Calculator';

export async function runningCuaPids(bundleId: string, signal: AbortSignal) {
  // Query AppKit for one application identity without reading windows or sending Apple Events.
  const output = await command('/usr/bin/osascript', ['-l', 'JavaScript', '-e', runningApplications, '--', bundleId], signal);
  const apps = appIdentities.parse(JSON.parse(output)).filter(app => app.bundleId === bundleId);
  if (bundleId === 'com.apple.calculator' && apps.some(app => app.executable !== calculatorExecutable)) {
    throw new Error('Unexpected Calculator application identity.');
  }
  return apps.map(app => app.pid);
}

export function cuaPidExists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return true;
  }
}

export function cuaControl(socketPath: string, method: 'metadata' | 'authorization_status' | 'revoke_authorization' | 'shutdown_if_pid',
  signal: AbortSignal, args?: { all: true } | { expected_pid: number }) {
  return new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let data = '';
    const result = (error?: Error, body?: unknown) => {
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      socket.destroy();
      if (error) reject(error);
      else resolve(body);
    };
    const abort = () => result(new Error('CuaDriver request stopped.'));
    const deadline = setTimeout(abort, 1_000);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) return abort();
    socket.setEncoding('utf8');
    socket.once('error', result);
    socket.once('end', () => result(new Error('CuaDriver closed without a control response.')));
    socket.once('connect', () => socket.write(JSON.stringify({ method, args }) + '\n'));
    socket.on('data', (chunk: string) => {
      data += chunk;
      if (data.length > 32_768) return result(new Error('CuaDriver control response was too large.'));
      const end = data.indexOf('\n');
      if (end < 0) return;
      try { result(undefined, envelope.parse(JSON.parse(data.slice(0, end))).result); }
      catch { result(new Error('CuaDriver control response was invalid.')); }
    });
  });
}

export class CuaDaemon {
  #launcher?: ChildProcess;
  #spawnFailed = false;
  readonly socket: string;
  readonly #pidFile: string;
  readonly #executable: string;
  #pid?: number;

  constructor(directory: string, private readonly appPath = installedApp) {
    this.socket = join(directory, 'driver.sock');
    this.#pidFile = join(directory, 'driver.pid');
    this.#executable = join(appPath, 'Contents', 'MacOS', 'cua-driver');
  }

  get pid() { return this.#pid; }
  get pgid() { return this.#launcher?.pid; }

  async #verifyExecutable(signal: AbortSignal) {
    if (await realpath(this.appPath) !== this.appPath || await realpath(this.#executable) !== this.#executable) {
      throw new Error('CuaDriver application path does not match.');
    }
    await command('/usr/bin/codesign', ['--verify', '--strict', '--deep', signingRequirement, this.appPath], signal);
    if (!parseCuaDriverCliVersion(await command(this.#executable, ['--version'], signal))) {
      throw new Error('Unsupported CuaDriver version.');
    }
  }

  async start(bundleId: string, allowButtons: boolean, signal: AbortSignal, daemonStarted: (pgid: number, manifestHash: string) => void,
    proxyStarted: (pgid: number) => void) {
    await this.#verifyExecutable(signal);
    const path = join(dirname(this.socket), 'manifest.yaml');
    const manifest = JSON.stringify({ version: 3, expires_after: '2h', idle_timeout: '10m',
      allow: { tools: ['list_windows', 'get_window_state', 'check_permissions', ...(allowButtons ? ['click'] : [])] },
      resources: { apps: [{ bundle_id: bundleId, launch: false, windows: 'all' }], desktop: { display: false } },
    });
    const hash = createHash('sha256').update('cua-driver-capability-manifest-v3\0').update(manifest).digest('hex');
    await writeFile(path, manifest, { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    const launcher = startGatedCua(this.#executable, ['serve',
      '--socket', this.socket, '--pid-file', this.#pidFile, '--permission-mode', 'bounded',
      '--capability-manifest', path, '--approve-capability-manifest', '--no-overlay', '--no-automation-prompts', '--no-permissions-gate',
    ], { env: { ...env, HOME: dirname(this.socket), XDG_CONFIG_HOME: dirname(this.socket) } }, ['ignore', 'ignore', 'ignore']);
    this.#launcher = launcher.child;
    this.#launcher.on('error', () => { this.#spawnFailed = true; });
    launcher.release(pgid => daemonStarted(pgid, hash));
    let fromFile: number | undefined;
    for (let i = 0; i < 32; i++) {
      signal.throwIfAborted();
      if (this.#spawnFailed || this.#launcher.exitCode !== null) throw new Error('CuaDriver could not start.');
      try {
        if ((await lstat(this.socket)).isSocket()) fromFile = await this.#readPid();
        if (fromFile) break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await delay(85, undefined, { signal });
    }
    const group = this.pgid;
    if (!fromFile || !group) throw new Error('CuaDriver did not publish its socket and PID.');
    await this.#verifyPeer(group, fromFile, hash, signal);
    this.#pid = fromFile;
    return new ManagedMcpStdio(this.#executable, ['mcp', '--embedded', '--socket', this.socket], { cua: true, beforeLaunch: proxyStarted });
  }

  async #readPid() {
    const value = (await readFile(this.#pidFile, 'utf8')).trim();
    return /^[1-9]\d{0,9}$/.test(value) ? Number(value) : undefined;
  }

  async #verifyPeer(group: number, pid: number, manifestHash: string, signal: AbortSignal) {
    const peer = identity.parse(await cuaControl(this.socket, 'metadata', signal));
    if (peer.pid !== pid || !await this.#isDriver(pid, group, signal)) throw new Error('CuaDriver process identity could not be verified.');
    const policy = configuration.parse(await cuaControl(this.socket, 'authorization_status', signal));
    if (policy.capability_manifest.sha256 !== manifestHash) {
      throw new Error('CuaDriver is not running the authorized manifest.');
    }
  }

  async recoverPrevious(group: number, manifestHash: string, assertOldOwner: () => void) {
    if (!processGroupExists(group)) return;
    const directory = dirname(this.socket);
    if (!/^\/tmp\/pegas-cua-[a-zA-Z0-9]{6}$/.test(directory) || !/^[a-f0-9]{64}$/.test(manifestHash)) {
      throw new Error('CuaDriver recovery record is invalid.');
    }
    const uid = process.getuid?.();
    const ownerDirectory = lstatSync(directory);
    const endpoint = lstatSync(this.socket);
    const pidFile = lstatSync(this.#pidFile);
    if (uid === undefined || !ownerDirectory.isDirectory() || ownerDirectory.uid !== uid || (ownerDirectory.mode & 0o077)
        || !endpoint.isSocket() || endpoint.uid !== uid || !pidFile.isFile() || pidFile.uid !== uid || pidFile.size > 32) {
      throw new Error('CuaDriver recovery requires a private directory and socket.');
    }
    const requireOwner = () => {
      assertOldOwner();
      const current = lstatSync(this.socket);
      if (!current.isSocket() || current.uid !== uid || current.dev !== endpoint.dev || current.ino !== endpoint.ino) {
        throw new Error('CuaDriver recovery socket identity changed.');
      }
    };
    const signal = AbortSignal.timeout(5_000);
    await this.#verifyExecutable(signal);
    const pid = await this.#readPid();
    if (!pid) throw new Error('CuaDriver recovery PID is invalid.');
    requireOwner();
    await this.#verifyPeer(group, pid, manifestHash, signal);
    await this.#shutdown(group, pid, requireOwner);
    assertOldOwner();
    const currentDirectory = await lstat(directory);
    if (currentDirectory.isDirectory() && currentDirectory.uid === uid
        && currentDirectory.dev === ownerDirectory.dev && currentDirectory.ino === ownerDirectory.ino) {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async #isDriver(pid: number, group: number, signal?: AbortSignal) {
    try {
      const output = await command('/bin/ps', ['-p', String(pid), '-o', 'pgid=,comm='], signal);
      return output.trim().replace(/\s+/, ' ') === `${group} ${this.#executable}`;
    }
    catch { return false; }
  }

  async stop() {
    const group = this.pgid;
    if (!group) return;
    if (!processGroupExists(group)) return this.#confirmSocketClosed();
    let pid = this.#pid;
    for (let i = 0; !pid && i < 8; i++) {
      if (!processGroupExists(group)) return this.#confirmSocketClosed();
      try { pid = await this.#readPid(); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (!pid) await delay(50);
    }
    if (!pid) {
      throw new Error('The CuaDriver process identity is unknown.');
    }
    await this.#shutdown(group, pid);
  }

  async #shutdown(group: number, pid: number, requireOwner = () => {}) {
    if (cuaPidExists(pid)) {
      if (!await this.#isDriver(pid, group)) throw new Error('The CuaDriver process identity changed.');
      requireOwner();
      const timeout = AbortSignal.timeout(2_000);
      await cuaControl(this.socket, 'revoke_authorization', timeout, { all: true }).catch(() => {
        // The isolated daemon must still shut down and its process group must be gone.
      });
      if (cuaPidExists(pid)) {
        requireOwner();
        await cuaControl(this.socket, 'shutdown_if_pid', AbortSignal.timeout(1_500), { expected_pid: pid }).catch(error => {
          if (cuaPidExists(pid)) throw error;
        });
      }
    }
    for (let i = 0; i < 20 && (cuaPidExists(pid) || processGroupExists(group)); i++) await delay(75);
    if (cuaPidExists(pid) || processGroupExists(group)) throw new Error('CuaDriver has not exited.');
    await this.#confirmSocketClosed();
  }

  #confirmSocketClosed() {
    return new Promise<void>((resolve, reject) => {
      const socket = createConnection(this.socket);
      socket.setTimeout(500, () => socket.destroy(new Error('CuaDriver socket state could not be confirmed.')));
      socket.once('connect', () => socket.destroy(new Error('CuaDriver still accepts connections.')));
      socket.once('error', error => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ECONNREFUSED') resolve();
        else reject(error);
      });
    });
  }
}
