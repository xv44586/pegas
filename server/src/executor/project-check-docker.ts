import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';

const exec = promisify(execFile);
const controlTimeout = 5_000;
const label = 'org.pegas.project-check';
const stageProject = '/bin/cp -RP /pegas-source/. /workspace/ && exec "$@"';
const inspected = z.object({
  Id: z.string().regex(/^[0-9a-f]{64}$/),
  Config: z.object({ Labels: z.record(z.string()).nullable() }),
  State: z.object({ Status: z.string(), ExitCode: z.number().int(), Running: z.boolean() }),
});

export interface ProjectCheckEngine {
  socket: string;
  binary: string;
}

export interface DockerCheckLease {
  name: string;
  scratch: string;
  socket: string;
  owner: string;
  engineId?: string;
  reconcileAfter?: number;
}

export function dockerCheckClient(engine: ProjectCheckEngine, scratch: string) {
  if (!isAbsolute(engine.binary) || !isAbsolute(engine.socket) || /[\r\n\x00?#]/.test(engine.socket)) {
    throw new Error('项目检查需要绝对路径的 Docker 程序和本机 Unix socket。');
  }
  return (args: string[], options: { timeout?: number; signal?: AbortSignal } = {}) => exec(
    engine.binary,
    ['--config', scratch, '--host', `unix://${engine.socket}`, ...args],
    { encoding: 'utf8', timeout: controlTimeout, maxBuffer: 1024 * 1024, ...options,
      env: { HOME: scratch, PATH: '/usr/bin:/bin' } },
  );
}

type Client = ReturnType<typeof dockerCheckClient>;

async function readEngineId(client: Client): Promise<string> {
  const { stdout } = await client(['info', '--format', '{{.OSType}} {{.ID}}']);
  const identity = /^linux ([A-Za-z0-9:._-]+)$/.exec(stdout.trim());
  if (!identity?.[1]) throw new Error('项目检查需要可核实的 Linux 容器环境。');
  return identity[1];
}

async function inspect(client: Client, lease: DockerCheckLease) {
  try {
    const { stdout } = await client(['container', 'inspect', lease.name]);
    const value = z.tuple([inspected]).parse(JSON.parse(stdout))[0];
    if (value.Config.Labels?.[label] !== lease.name) throw new Error('项目检查容器归属无法核实。');
    return value;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    if (stderr.split('\n').some((line) => line.trim().endsWith(`No such container: ${lease.name}`)
      || line.trim().endsWith(`No such object: ${lease.name}`))) return null;
    throw error;
  }
}

export async function removeCheckContainer(engine: ProjectCheckEngine, lease: DockerCheckLease): Promise<void> {
  const client = dockerCheckClient(engine, lease.scratch);
  if (await readEngineId(client) !== lease.engineId) throw new Error('项目检查的容器引擎身份已变化。');
  const existing = await inspect(client, lease);
  if (!existing) return;
  try {
    await client(['container', 'rm', '--force', existing.Id]);
  } catch {
    // A simultaneous exit and removal is successful only if the daemon confirms absence.
  }
  if (await inspect(client, lease)) throw new Error('项目检查容器尚未清理。');
}

export async function runDockerProjectCheck(params: {
  engine: ProjectCheckEngine; lease: DockerCheckLease; workspace: string; image: string;
  argv: [string, ...string[]]; timeoutMs: number; signal: AbortSignal; authorize: () => void | Promise<void>;
  claim: () => void; cleared: () => void; onCleanupPending: () => void;
}): Promise<{ exitCode: number; output: string; timedOut: boolean }> {
  const { engine, lease, workspace, image, argv, timeoutMs, signal, authorize, claim, cleared, onCleanupPending } = params;
  const socket = await realpath(engine.socket);
  const socketStat = await stat(socket, { bigint: true });
  if (!socketStat.isSocket()) throw new Error('项目检查的 Docker Unix socket 不可用。');
  if (/[,"\r\n]/.test(workspace)) throw new Error('项目检查暂存路径包含运行环境不支持的字符。');
  const client = dockerCheckClient(engine, lease.scratch);
  const [engineId, { stdout: imageVolumes }] = await Promise.all([
    readEngineId(client), client(['image', 'inspect', '--format', '{{json (index .Config "Volumes")}}', image]),
  ]);
  lease.engineId = engineId;
  const volumes = JSON.parse(imageVolumes) as Record<string, unknown> | null;
  if (volumes && Object.keys(volumes).length) throw new Error('项目检查镜像须使用无声明卷的本地镜像。');
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!uid || gid === undefined) throw new Error('项目检查需要以普通用户运行。');
  const verifyEndpoint = async () => {
    const current = await stat(socket, { bigint: true });
    if (current.dev !== socketStat.dev || current.ino !== socketStat.ino || await realpath(engine.socket) !== socket
      || await readEngineId(client) !== lease.engineId) throw new Error('项目检查运行环境在执行中已变化。');
  };
  await verifyEndpoint();
  await authorize();
  signal.throwIfAborted();
  lease.reconcileAfter = Date.now() + 30_000;
  claim();
  let created = false;
  let started = false;
  try {
    const { stdout } = await client([
      'container', 'create', '--pull=never', '--name', lease.name, '--label', `${label}=${lease.name}`, '--network=none',
      '--read-only', '--log-driver=none', '--cap-drop=ALL', '--security-opt=no-new-privileges:true', '--security-opt=seccomp=builtin', '--no-healthcheck',
      '--pids-limit=128', '--memory=1024m', '--cpus=2', '--user', `${uid}:${gid}`, '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
      '--tmpfs', `/workspace:rw,exec,nosuid,nodev,size=512m,uid=${uid},gid=${gid},mode=0700`,
      '--mount', `type=bind,source=${workspace},target=/pegas-source,readonly`, '--workdir', '/workspace',
      '--env', 'HOME=/tmp', '--env', 'TMPDIR=/tmp', '--entrypoint', '/bin/sh', image, '-c', stageProject, 'pegas-project-check', ...argv,
    ]);
    const id = stdout.trim();
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('项目检查容器未返回有效身份。');
    await verifyEndpoint();
    created = true;
    delete lease.reconcileAfter;
    claim();
    await authorize();
    signal.throwIfAborted();
    started = true;
    let output = '';
    const checkTimer = AbortSignal.timeout(timeoutMs);
    try {
      const result = await client(['container', 'start', '--attach', id], { timeout: 0, signal: AbortSignal.any([signal, checkTimer]) });
      output = result.stdout + result.stderr;
    } catch (error) {
      signal.throwIfAborted();
      if (checkTimer.aborted) return { exitCode: -1, output: '', timedOut: true };
      const result = error as { stdout?: string; stderr?: string };
      output = (result.stdout ?? '') + (result.stderr ?? '');
    }
    await verifyEndpoint();
    const result = await inspect(client, lease);
    if (!result || result.Id !== id || result.State.Running || result.State.Status !== 'exited') {
      throw new Error('项目检查容器未返回可核实的结论。');
    }
    return { exitCode: result.State.ExitCode, output, timedOut: false };
  } finally {
    let attempts = 0;
    for (;;) {
      try {
        await removeCheckContainer(engine, lease);
        if (created) cleared();
        else onCleanupPending(); // A timed-out create may still be completing on the daemon. It was never started.
        break;
      } catch (error) {
        if (attempts++ === 0) onCleanupPending();
        if (!started) throw error;
        await delay(500);
      }
    }
  }
}
