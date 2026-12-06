import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import type { CuaSetupStatus } from '@pegas/contracts';

const driverId = 'com.trycua.driver';
const installedApp = '/Applications/CuaDriver.app';
const signingRequirement = `-R=identifier "${driverId}" and anchor apple generic and certificate leaf[subject.OU] = "YCK386LBJ7"`;
const exec = promisify(execFile);

type RunCommand = (binary: string, args: string[], timeout: number, signal: AbortSignal) => Promise<string>;

const runCommand: RunCommand = async (binary, args, timeout, signal) => {
  const { stdout } = await exec(binary, args, {
    encoding: 'utf8', timeout, signal, maxBuffer: 64 * 1024,
    env: { HOME: homedir(), PATH: '/usr/bin:/bin', CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_TELEMETRY_ENABLED: '0',
      CUA_DRIVER_RS_UPDATE_CHECK: '0' },
  });
  return stdout;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

type Inspection = { status: CuaSetupStatus; executable?: string };

export function createSetupDoctor(appPath = installedApp, run = runCommand) {
  const lifetime = new AbortController();
  const command = (binary: string, args: string[], timeout = 12_000) => run(binary, args, timeout, lifetime.signal);
  let reading: Promise<Inspection> | undefined;
  let granting: Promise<CuaSetupStatus> | undefined;

  async function inspect(): Promise<Inspection> {
    let executable: string;
    try {
      const actualApp = await realpath(appPath);
      if (actualApp !== appPath) return { status: { state: 'untrusted' } };
      executable = await realpath(join(actualApp, 'Contents', 'MacOS', 'cua-driver'));
      if (!executable.startsWith(actualApp + sep) || !(await stat(executable)).isFile()) {
        return { status: { state: 'untrusted' } };
      }
    } catch (error) {
      return { status: { state: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreachable' } };
    }

    try {
      await command('/usr/bin/codesign', ['--verify', '--strict', '--deep', signingRequirement, appPath]);
    } catch {
      return { status: { state: 'untrusted' } };
    }

    let versionOutput: string;
    try {
      versionOutput = await command(executable, ['--version']);
    } catch {
      return { status: { state: 'unreachable' } };
    }
    // Require CuaDriver >= 0.67.0 within the validated 0.x protocol line.
    const match = /^cua-driver (0\.(\d+)\.(\d+))$/.exec(versionOutput.trim());
    if (!match || Number(match[2]) < 67) return { status: { state: 'incompatible' } };
    const version = match[1]!;

    try {
      const status = asRecord(JSON.parse(await command(executable, ['permissions', 'status', '--json'])));
      const source = asRecord(status?.source);
      if (source?.attribution === 'driver-daemon' && source.bundle_id === driverId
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
          await command(executable, ['permissions', 'grant'], 360_000);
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
