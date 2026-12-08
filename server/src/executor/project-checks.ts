import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import type { PegasConfig } from '../config.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ExecutorHandle } from './adapter.js';
import type { projectCommandControl, ProjectCommandProfile } from './project-command-approval.js';
import { snapshotProjectSource } from './check-source-snapshot.js';
import { removeCheckContainer, runDockerProjectCheck, type DockerCheckLease } from './project-check-docker.js';

const profileSchema = z.object({
  name: z.string().regex(/^[\p{L}\p{N} _.-]{1,70}$/u),
  image: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  command: z.tuple([z.string().regex(/^\/[a-zA-Z0-9_./-]+$/)]).rest(z.string().max(1024).refine((arg) => !arg.includes('\0'))),
  timeoutSeconds: z.number().int().min(1).max(600).default(120),
}).strict();
type Profile = z.infer<typeof profileSchema>;
const additionalProfileSchema = profileSchema.extend({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/u),
  preauthorize: z.boolean().default(false),
});
const projectSchema = profileSchema.extend({
  additionalChecks: z.array(additionalProfileSchema).max(5).default([])
    .refine((checks) => new Set(checks.map(({ id }) => id)).size === checks.length, 'check IDs must be unique within a project'),
});
type ProjectProfile = z.infer<typeof projectSchema>;
type AdditionalProfile = z.infer<typeof additionalProfileSchema>;
const configSchema = z.object({ projects: z.record(projectSchema) }).strict();
const leaseStoreKey = 'project-check.leases';
const serviceInstance = randomUUID();
const activeChecks = new Set<string>();
const recoveryPasses = new WeakMap<OpsRepository, Promise<void>>();
const masker = new PrivacyMasker();

async function getProfile(homeDir: string, projectId: string): Promise<ProjectProfile | undefined> {
  const path = join(homeDir, 'v3-project-checks.json');
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 64 * 1024) throw new Error('invalid project check file');
    const config = configSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    return Object.hasOwn(config.projects, projectId) ? config.projects[projectId] : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('v3-project-checks.json 无法读取或格式无效。');
  }
}

function orderedChecks({ additionalChecks, ...standard }: ProjectProfile): ProjectCommandProfile[] {
  return [standard, ...additionalChecks];
}

export async function configuredChecks(homeDir: string, projectId: string) {
  const profile = await getProfile(homeDir, projectId);
  return profile && orderedChecks(profile);
}

function findCheck({ additionalChecks, ...standard }: ProjectProfile, id?: string): Profile | AdditionalProfile | undefined {
  return id === undefined ? standard : additionalChecks.find((check) => check.id === id);
}

function getLeases(ops: OpsRepository): DockerCheckLease[] {
  return ops.getKv<DockerCheckLease[]>(leaseStoreKey) ?? [];
}

export async function confirmProjectChecksStopped(config: PegasConfig, ops: OpsRepository) {
  await recoverInterruptedProjectChecks(config, ops);
  if (getLeases(ops).length) throw new Error('Could not confirm that every project check stopped.');
}

async function reconcileProjectChecks(config: PegasConfig, ops: OpsRepository): Promise<void> {
  const engine = config.projectCheckEngine;
  if (!engine) return;
  const pending = getLeases(ops).filter((lease) => !activeChecks.has(lease.name) && (lease.reconcileAfter ?? 0) <= Date.now());
  if (pending.length === 0) return;
  const root = await realpath(config.tmpDir);
  for (const lease of pending) {
    if (lease.socket !== engine.socket || !/^pegas-check-[a-f0-9-]{36}$/.test(lease.name)
      || dirname(lease.scratch) !== root || !basename(lease.scratch).startsWith('project-check-')) continue;
    try {
      await removeCheckContainer(engine, lease);
      await rm(lease.scratch, { recursive: true, force: true });
      ops.setKv(leaseStoreKey, getLeases(ops).filter((saved) => saved.name !== lease.name));
    } catch {
      // Retain the lease so the next pass can try the same engine.
    }
  }
}

export function recoverInterruptedProjectChecks(config: PegasConfig, ops: OpsRepository): Promise<void> {
  const existing = recoveryPasses.get(ops);
  if (existing) return existing;
  const recovery = reconcileProjectChecks(config, ops).finally(() => recoveryPasses.delete(ops));
  recoveryPasses.set(ops, recovery);
  return recovery;
}

export function projectCheckRecovery(config: PegasConfig, ops: OpsRepository) {
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    get isBusy() { return recoveryPasses.has(ops); },
    start() {
      if (!config.projectCheckEngine || timer) return;
      timer = setInterval(() => {
        void recoverInterruptedProjectChecks(config, ops).catch(() => console.warn('[pegas] Could not retry project check recovery.'));
      }, 5_000).unref();
    },
    stop() { clearInterval(timer); timer = undefined; },
    waitForIdle() { return recoveryPasses.get(ops); },
  };
}

interface CheckContext {
  config: PegasConfig;
  ops: OpsRepository;
  taskId: string;
  runId: string;
  projectId: string;
  authorize: () => string;
  revokeTools: () => void;
  publishProgress: (text: string) => void;
  skipForBudget: (summary: string) => boolean;
  readOnlyWorkspaceUnchanged?: () => boolean | undefined;
  rememberedRule?: (root: string, checks: ProjectCommandProfile[]) => string | undefined;
  mayAutoRunAdditional?: () => boolean;
  commandApproval?: ReturnType<typeof projectCommandControl>;
}

type CheckReport = {
  name: string;
  status: 'passed' | 'failed' | 'timed_out' | 'unavailable';
  image: string;
  sourceDigest: string | null;
  checkId?: string;
  exitCode: number | null;
  durationMs: number;
  outputPreview: string;
};

function publishCheckProgress(context: CheckContext, text: string): void {
  try {
    context.publishProgress(text);
  } catch {
    console.warn('[pegas] Could not publish project check progress.');
  }
}

async function performCheck(
  context: CheckContext, profile: ProjectCommandProfile, signal: AbortSignal, expectedSource?: string, approved = false, ruleId?: string,
): Promise<CheckReport> {
  const { config, ops, taskId, runId, projectId } = context;
  const began = Date.now();
  const additional = 'id' in profile ? profile : undefined;
  const report: CheckReport = {
    name: profile.name, image: profile.image, status: 'unavailable', sourceDigest: null, exitCode: null, durationMs: 0, outputPreview: '',
    ...(additional ? { checkId: additional.id } : {}),
  };
  let scratch: string | undefined;
  let lease: DockerCheckLease | undefined;
  try {
    const engine = config.projectCheckEngine;
    if (!engine) throw new Error('请配置项目检查的本机 Docker 环境。');
    if (getLeases(ops).some((saved) => !activeChecks.has(saved.name) && saved.owner !== serviceInstance)) {
      throw new Error('等待清理上次未确认停止的项目检查。');
    }
    const root = context.authorize();
    const verifyRoot = () => {
      if (context.authorize() !== root) throw new Error('检查期间事项工作区已变化。');
    };
    const verifyAuthority = async () => {
      const current = await getProfile(config.homeDir, projectId);
      if (!current || JSON.stringify(findCheck(current, additional?.id)) !== JSON.stringify(profile)) {
        throw new Error('项目检查配置已变化，请重新运行。');
      }
      if (ruleId && context.rememberedRule?.(root, orderedChecks(current)) !== ruleId) {
        throw new Error('项目审批规则或当前权限已变化，请重新运行。');
      }
      if (additional && !approved && !ruleId && !context.mayAutoRunAdditional?.()) throw new Error('额外项目检查的工作区自动授权已变化。');
      verifyRoot();
      signal.throwIfAborted();
    };
    await verifyAuthority();
    scratch = await mkdtemp(join(await realpath(config.tmpDir), 'project-check-'));
    const stage = join(scratch, 'workspace');
    await mkdir(stage, { mode: 0o700 });
    report.sourceDigest = await snapshotProjectSource(root, stage, signal);
    if (expectedSource && report.sourceDigest !== expectedSource) throw new Error('各项检查必须验证同一份工作区版本，请重新运行。');
    const claim: DockerCheckLease = { name: `pegas-check-${randomUUID()}`, scratch, socket: engine.socket, owner: serviceInstance };
    const authorize = async () => {
      if (additional || expectedSource) {
        verifyRoot();
        if (await snapshotProjectSource(root, undefined, signal) !== report.sourceDigest) {
          throw new Error('额外项目检查开始前源码已变化，请重新运行。');
        }
      }
      await verifyAuthority();
    };
    activeChecks.add(claim.name);
    const result = await runDockerProjectCheck({
      engine, lease: claim, workspace: stage, image: profile.image, argv: profile.command,
      timeoutMs: profile.timeoutSeconds * 1000, signal, authorize,
      claim: () => {
        ops.setKv(leaseStoreKey, [...getLeases(ops).filter((saved) => saved.name !== claim.name), claim]);
        lease = claim;
      },
      cleared: () => { ops.setKv(leaseStoreKey, getLeases(ops).filter((saved) => saved.name !== claim.name)); lease = undefined; },
      onCleanupPending: () => publishCheckProgress(context, '正在回收项目检查，等待运行环境确认容器已停止。'),
    }).finally(() => { activeChecks.delete(claim.name); });
    await verifyAuthority();
    const currentDigest = await snapshotProjectSource(root, undefined, signal);
    if (currentDigest !== report.sourceDigest) throw new Error('检查期间项目文件已变化，请重新运行。');
    await verifyAuthority();
    report.status = result.timedOut ? 'timed_out' : result.exitCode === 0 ? 'passed' : 'failed';
    report.exitCode = result.timedOut ? null : result.exitCode;
    report.outputPreview = masker.mask(result.output).slice(0, 1_000);
  } catch (error) {
    signal.throwIfAborted();
    const e = error instanceof Error ? error : null;
    report.outputPreview = e && !('cmd' in e) && !('path' in e) ? e.message.slice(0, 400) : '隔离运行环境或检查副本不可用。';
  } finally {
    if (scratch && !lease) {
      try {
        await rm(scratch, { recursive: true, force: true });
      } catch {
        ops.appendAudit({ taskId, runId, entryType: 'project_check_cleanup', summary: '项目检查已停止，暂存副本清理失败。', detail: {} });
      }
    }
  }
  report.durationMs = Date.now() - began;
  return report;
}

export async function enableProjectCheck(context: CheckContext): Promise<((worker: ExecutorHandle) => ExecutorHandle) | undefined> {
  const approval = context.commandApproval;
  const project = await getProfile(context.config.homeDir, context.projectId).catch((error: unknown) => {
    if (!approval?.resuming) throw error;
  });
  if (!project && !approval?.resuming) return;
  return (worker) => {
    const controller = new AbortController();
    let checking: Promise<CheckReport> | undefined;
    let checkFinished = false;
    return {
      ...worker,
      requiresStopConfirmation: true,
      async cancel() {
        const showStopping = checking && !checkFinished && !controller.signal.aborted;
        controller.abort();
        if (showStopping) publishCheckProgress(context, '正在停止项目检查，等待容器退出。');
        try {
          await worker.cancel();
        } finally {
          try {
            await checking;
          } catch (error) {
            if (!controller.signal.aborted) throw error;
            // Aborting the check rejects its promise after the Docker cleanup settles.
          }
        }
      },
      async *events() {
        const events = approval?.resuming ? [{ type: 'completed', summary: '' } as const] : worker.events();
        for await (const event of events) {
          if (event.type !== 'completed' || context.skipForBudget(event.summary)) {
            yield event;
            continue;
          }
          if (controller.signal.aborted) return;
          if (!project) throw new Error('获批的项目检查配置已失效，请重新运行事项。');
          const readOnlyWorkspaceUnchanged = context.readOnlyWorkspaceUnchanged?.();
          if (readOnlyWorkspaceUnchanged !== undefined) {
            if (!approval?.resuming && readOnlyWorkspaceUnchanged) yield event;
            else yield { type: 'failed', error: '只读权限下无法确认项目改动已检查。已有改动保留在事项 Diff 中。' };
            continue;
          }
          context.revokeTools();
          const { additionalChecks, ...standard } = project;
          const automatic = context.mayAutoRunAdditional?.() === true;
          const additional = approval?.skipped() ? [] : additionalChecks;
          const plan = approval?.resuming ? approval.claim() : undefined;
          const needsApproval = additional.some(({ preauthorize }) => !automatic || !preauthorize);
          const ruleId = !plan && needsApproval ? context.rememberedRule?.(context.authorize(), orderedChecks(project)) : undefined;
          const checks: ProjectCommandProfile[] = plan?.checks ?? [standard, ...additional.filter(check => ruleId || (automatic && check.preauthorize))];
          if (plan) {
            if (context.authorize() !== plan.root || checks.some((check) =>
              JSON.stringify(findCheck(project, check.id)) !== JSON.stringify(check))) {
              throw new Error('获批的项目检查或工作区已变化，请重新运行事项。');
            }
          } else if (approval && needsApproval && !ruleId) {
            const root = context.authorize();
            const sourceDigest = await snapshotProjectSource(root, undefined, controller.signal);
            if (controller.signal.aborted) return;
            yield { type: 'project_check_preview' };
            if (controller.signal.aborted) return;
            if (context.authorize() !== root) throw new Error('审批申请期间事项工作区已变化。');
            approval.park({ summary: event.summary, root, sourceDigest, checks: [standard, ...additional] });
            return;
          }
          const passed: string[] = [];
          let sourceDigest = plan?.sourceDigest;
          for (const profile of checks) {
            yield { type: 'text_delta', text: `正在运行项目检查「${profile.name}」。`, committed: true };
            if (controller.signal.aborted) return;
            checkFinished = false;
            checking = performCheck(context, profile, controller.signal, sourceDigest, Boolean(plan), ruleId).finally(() => { checkFinished = true; });
            let report: CheckReport;
            try {
              report = await checking;
            } catch (error) {
              if (controller.signal.aborted) return;
              throw error;
            }
            if (controller.signal.aborted) return;
            const conclusion = report.status === 'passed' ? '通过' : report.status === 'failed' ? `失败（退出码 ${report.exitCode}）`
              : report.status === 'timed_out' ? '超时' : '不可用';
            const heading = `项目检查「${report.name}」${conclusion}。`;
            context.ops.appendAudit({ taskId: context.taskId, runId: context.runId, entryType: 'project_check', summary: heading, detail: ruleId ? { ...report, ruleId } : report });
            if (report.status !== 'passed') {
              yield { type: 'failed', error: report.status === 'unavailable' && report.outputPreview ? `${heading}${report.outputPreview}` : heading };
              break;
            }
            passed.push(heading);
            sourceDigest = report.sourceDigest!;
          }
          if (passed.length === checks.length) yield { type: 'completed', summary: `${passed.join('\n')}\n\n${plan?.summary ?? event.summary}` };
        }
      },
    };
  };
}
