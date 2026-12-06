import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { CUA_DRIVER_APP, CUA_DRIVER_BUNDLE_ID, CUA_DRIVER_SIGNING_REQUIREMENT, CUA_DRIVER_VERSION, parseCuaDriverCliVersion, type CuaSetupStatus } from '@pegas/contracts';

const installedApp = join('/Applications', CUA_DRIVER_APP);
const offlineEnv = { CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_UPDATE_CHECK: '0' };
const privacySettings = 'x-apple.systempreferences:com.apple.preference.security?Privacy_';
const exec = promisify(execFile);

type RunCommand = (binary: string, args: string[], timeout: number, signal: AbortSignal) => Promise<string>;

const runCommand: RunCommand = async (binary, args, timeout, signal) => {
  const { stdout } = await exec(binary, args, {
    encoding: 'utf8', timeout, signal, maxBuffer: 64 * 1024,
    env: { HOME: homedir(), PATH: '/usr/bin:/bin', ...offlineEnv },
  });
  return stdout;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

type Inspection = { status: CuaSetupStatus; executable?: string };

export function createSetupDoctor(appPath = installedApp, run = runCommand, bundled = false) {
  const lifetime = new AbortController();
  const command = (binary: string, args: string[], timeout = 12_000) => run(binary, args, timeout, lifetime.signal);
  let reading: Promise<Inspection> | undefined;
  let granting: Promise<CuaSetupStatus> | undefined;

  async function bundledPermissions(mode: 'status' | 'request' | 'probe') {
    const workspace = await mkdtemp(join(tmpdir(), 'pegas-cua-permissions-'));
    try {
      const directory = await realpath(workspace);
      const file = join(directory, 'cua-driver-permissions-pegas.json');
      await writeFile(file, '', { flag: 'wx', mode: 0o600 });
      // The pinned driver's public permissions CLI always targets /Applications.
      // Its one-shot permission host accepts the actual signed bundle via LaunchServices.
      const args = ['-n', '-W', '-g', '--env', `TMPDIR=${directory}`,
        ...Object.entries(offlineEnv).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
        appPath, '--args', '__permissions-host-request', '--result-file', file];
      if (mode === 'status') args.push('--status-only');
      if (mode === 'probe') args.push('--probe-direct-capture');
      await command('/usr/bin/open', args, mode === 'status' ? 12_000 : 180_000);
      if ((await stat(file)).size > 64 * 1024) throw new Error('CuaDriver permissions response exceeded its limit.');
      return asRecord(JSON.parse(await readFile(file, 'utf8')))?.structuredContent;
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }

  async function inspect(): Promise<Inspection> {
    let executable: string;
    try {
      const actualApp = await realpath(appPath);
      if (actualApp !== appPath) return { status: { state: 'untrusted' } };
      executable = await realpath(join(actualApp, 'Contents', 'MacOS', 'cua-driver'));
      if (!executable.startsWith(actualApp + sep) || (bundled && executable !== join(actualApp, 'Contents', 'MacOS', 'cua-driver'))
          || !(await stat(executable)).isFile()) {
        return { status: { state: 'untrusted' } };
      }
    } catch (error) {
      return { status: { state: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreachable' } };
    }

    try {
      await command('/usr/bin/codesign', ['--verify', '--strict', '--deep', CUA_DRIVER_SIGNING_REQUIREMENT, appPath]);
    } catch {
      return { status: { state: 'untrusted' } };
    }

    let versionOutput: string;
    try {
      versionOutput = await command(executable, ['--version']);
    } catch {
      return { status: { state: 'unreachable' } };
    }
    const version = parseCuaDriverCliVersion(versionOutput);
    if (!version || (bundled && version !== CUA_DRIVER_VERSION)) return { status: { state: 'incompatible' } };

    try {
      const status = asRecord(bundled ? await bundledPermissions('status')
        : JSON.parse(await command(executable, ['permissions', 'status', '--json'])));
      const source = asRecord(status?.source);
      if (source?.attribution === 'driver-daemon' && source.bundle_id === CUA_DRIVER_BUNDLE_ID
          && typeof source.executable === 'string' && await realpath(source.executable) === executable
          && typeof status?.accessibility === 'boolean' && typeof status.screen_recording === 'boolean') {
        const accessibility = status.accessibility;
        const screenRecording = status.screen_recording;
        return { executable, status: { state: accessibility && screenRecording ? 'granted' : 'missing_permissions',
          version, accessibility, screenRecording } };
      }
    } catch {
      // A changed, unreachable or unrecognized daemon does not establish a grant.
    }
    return { executable, status: { state: 'unknown', version } };
  }

  function read(): Promise<Inspection> {
    reading ??= inspect().finally(() => { reading = undefined; });
    return reading;
  }

  return {
    async status(): Promise<CuaSetupStatus> { return (await read()).status; },
    grant(): Promise<CuaSetupStatus> {
      granting ??= (async () => {
        const { executable, status } = await read();
        if (!executable) return status;
        try {
          if (bundled) {
            await bundledPermissions(status.state === 'granted' ? 'probe' : 'request');
            if (status.state === 'missing_permissions') {
              await command('/usr/bin/open', [privacySettings + (status.accessibility ? 'ScreenCapture' : 'Accessibility')]);
            }
          } else {
            await command(executable, ['permissions', 'grant'], 360_000);
          }
        } catch {
          // The user can finish or dismiss the native guide separately.
        }
        await reading;
        return (await read()).status;
      })().finally(() => { granting = undefined; });
      return granting;
    },
    close() { lifetime.abort(); },
  };
}
