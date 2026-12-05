import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskSchema } from '../packages/contracts/src/index.js';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { LocalBridgeServer } from '../server/src/bridge/local-bridge.js';
import { WorkspaceToolSession } from '../server/src/bridge/workspace-tools.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { draftSkill, installSkill, snapshotSkills } from '../server/src/domain/skill-store.js';
import { findPiResumeFile, recordPiSessionBinding } from '../server/src/executor/adapters/pi-rpc-session.js';
import { piRunTools } from '../server/src/executor/adapters/pi-workspace-extension.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { prepareWorkspaceControls } from '../server/src/executor/run-workspace.js';
import { WorkerStepBudget } from '../server/src/executor/worker-step-budget.js';
import { applyWorkspaceEditTicket, parkWorkspaceEdit, recoverWorkspaceEditRuns, workspaceEditTicketKey } from '../server/src/executor/workspace-approval.js';
import { queueParkedResume } from '../server/src/scheduler/approval-resume.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const name = 'summary-check';
const skill = (instructions: string, n = name, disabled = false) => `---\nname: ${n}\ndescription: Summarize reviewed records.\n${disabled ? 'disable-model-invocation: true\n' : ''}---\n\n${instructions}\n`;
const content = skill('Preserve the three accepted rows.');

async function withFixture<T>(test: (fixture: ReturnType<typeof fixture>) => T | Promise<T>, projectId: string | null = null) {
  const home = mkdtempSync(join(tmpdir(), 'pegas-ex09-'));
  const instance = fixture(home, projectId);
  try {
    await new Promise<void>(resolve => instance.server.listen(0, '127.0.0.1', resolve));
    return await test(instance);
  } finally {
    await new Promise<void>(resolve => instance.server.close(() => resolve()));
    instance.tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function fixture(home: string, projectId: string | null) {
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_V3_PI_RPC: '1', PEGAS_API_TOKEN: randomUUID() });
  const root = join(home, 'skills');
  mkdirSync(root);
  const path = join(root, name, 'SKILL.md');
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const projects = new ProjectRepository(tx);
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const executors = new ExecutorRegistry();
  const manager = new RunManager({
    stores: { projects, tasks, ops },
    runtime: { config, executors },
    control: { sse },
  });
  const dispatch = vi.spyOn(manager, 'startRun').mockResolvedValue(undefined);
  const { server } = createApiServer({ config, tx, tasks, projects, ops, sse, executors, runManager: manager });
  const now = new Date().toISOString();
  const registerProject = (id: string) => projects.upsert({
    id, name: 'Fixture project', description: '', workspacePaths: [], worktreeBootstrapCmd: null,
    defaultExecutor: 'pi', mergePolicy: 'manual', allowedConnectionIds: [], archivedAt: null, createdAt: now, updatedAt: now,
  });
  if (projectId) registerProject(projectId);
  const runId = 'run-skill';
  const task = TaskSchema.parse({ id: 'task-skill', title: '保存个人工作方式', intent: '把刚才的流程沉淀为 Skill', clarifiedGoal: null,
    projectId, executorId: 'pi', status: 'queued', activeRunId: runId, workspaceMode: { kind: 'none' },
    mergedAt: null, reopenedCount: 0, upstreamTaskIds: [], createdAt: now, updatedAt: now });
  tasks.insertTask(task);
  tasks.writeAheadQueuedRun(task, runId);
  tasks.claimQueuedRun(task.id, runId);
  const stop = vi.fn();
  const prepareControls = () => prepareWorkspaceControls({
    config, ops, bridge: new LocalBridgeServer(config.bridgeSocketPath, config.tmpDir), task, runId,
    workspace: { workDir: home, branchName: null, project: projectId ? projects.getById(projectId) : null },
    budget: new WorkerStepBudget(40), readPolicy: () => 'ask', checkRunning: () => true,
    canReadImages: () => false, publishProgress() {},
    approvals: { ledger: { ops, tasks, sse, artifactsDir: config.artifactsDir }, stop },
  });
  let canDraft = true;
  const session = (snapshot = snapshotSkills(home)) => new WorkspaceToolSession({
    authorize: () => { throw new Error('fixture has no Git workspace'); }, reserve() {},
    skills: { home, snapshot, canDraft: () => canDraft, park: (operation) =>
      parkWorkspaceEdit({ ops, tasks, sse, artifactsDir: config.artifactsDir }, task, runId, operation, stop) },
  });
  const api = (url: string, input?: object) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${url}`, {
    headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
    ...(input ? { method: 'POST', body: JSON.stringify(input) } : {}), signal: AbortSignal.timeout(2500),
  });
  const propose = (tools: WorkspaceToolSession, input = { name, content }) =>
    tools.run({ callId: randomUUID(), tool: 'propose_skill', args: input });
  const approval = async () => {
    const { approvals: [card] } = await (await api('/v1/approvals')).json();
    return { card, url: `/v1/approvals/${encodeURIComponent(card.id)}/resolve` };
  };
  const runApproved = (id: string) => applyWorkspaceEditTicket(ops, tasks, task, id, undefined, undefined, (operation) =>
    installSkill(home, operation, () => {
      if (!canDraft) throw new Error('fixture disallows writes');
    }));
  return { tx, tasks, ops, task, runId, path, root, home, server, stop, dispatch, approval, api, session, propose, runApproved, prepareControls, registerProject,
    makeReadOnly() { canDraft = false; },
  };
}

describe('EX-09 V3 Skill lifecycle', () => {
  it('keeps approved Skill reads and reminders available in a project without registering or accepting proposals', async () => {
    await withFixture(async ({ path, root, home, ops, stop, propose, prepareControls }) => {
      mkdirSync(join(root, name));
      writeFileSync(path, content);
      const controls = await prepareControls();
      const tools = piRunTools({ ...controls, skills: controls.skillRuntime, canAskClarification: true });
      expect(tools).toContain('read');
      expect(tools).toContain('pegas_schedule_followup');
      expect(tools).not.toContain('propose_reminder');
      expect(tools).not.toContain('propose_skill');
      expect(controls.workspaceTools?.reminders?.canDraft()).toBe(true);
      const [entry] = controls.skillRuntime!.files;
      entry.location = join(home, 'run-catalog', name, 'SKILL.md');
      const session = new WorkspaceToolSession(controls.workspaceTools!);
      expect(session.run({ callId: randomUUID(), tool: 'read', args: { path: entry.location } })).toMatchObject({ ok: true, data: { content } });
      expect(propose(session, { name: 'another-skill', content: skill('A project draft.', 'another-skill') })).toMatchObject({ ok: false, error: 'workspace_read_only' });
      expect(stop).not.toHaveBeenCalled();
      expect(ops.listPendingApprovals()).toEqual([]);
    }, 'fixture-project');
  });

  it('revokes a personal Skill proposal capability when the task moves into a project', async () => {
    await withFixture(async ({ task, tasks, stop, propose, prepareControls, registerProject }) => {
      const controls = await prepareControls();
      expect(controls.skillRuntime?.allowProposals).toBe(true);
      const project = registerProject('fixture-project');
      tasks.updateTaskWorkspace(task.id, { projectId: project.id, workspaceMode: task.workspaceMode });
      expect(propose(new WorkspaceToolSession(controls.workspaceTools!))).toMatchObject({ ok: false, error: 'workspace_read_only' });
      expect(stop).not.toHaveBeenCalled();
    });
  });

  it('blocks both approving and applying old project Skill tickets', async () => {
    await withFixture(async ({ path, tasks, ops, task, runId, session, propose, approval, api, runApproved, dispatch }) => {
      // Seed the project approval through the old Worker path before testing the new execution boundaries.
      expect(propose(session())).toMatchObject({ parked: true });
      const { card, url } = await approval();
      const response = await api(url, { decision: 'approved', expectedPayloadDigest: card.payloadDigest });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: 'skill_personal_scope_required' });
      expect(dispatch).not.toHaveBeenCalled();
      expect(ops.getApproval(card.id)?.status).toBe('pending');

      // Treat the ticket as already approved by an older service when the new service starts.
      const resumedRunId = ops.inTransaction(() => {
        const parent = tasks.getCurrentParkedRun(tasks.getTask(task.id), runId, 'waiting_approval')!;
        const { run } = queueParkedResume({ tasks, ops, policy: 'ask' }, task, parent, { kind: 'approval', resumeNote: 'Old approved Skill.' });
        ops.resolveApproval(card.id, 'approved', null, run.id);
        ops.setKv(workspaceEditTicketKey(run.id), { approvalId: card.id, state: 'ready' });
        return run.id;
      });
      expect(tasks.claimQueuedRun(task.id, resumedRunId)).toBe(true);
      expect(() => runApproved(resumedRunId)).toThrow('个人事项');
      expect(existsSync(path)).toBe(false);
      expect(ops.getKv(workspaceEditTicketKey(resumedRunId))).toMatchObject({ state: 'ready' });
    }, 'fixture-project');
  });

  it('parks an exact non-project Skill draft and applies a single approved write', async () => {
    await withFixture(async ({ path, home, ops, dispatch, tasks, task, stop, session, propose, approval, api, runApproved }) => {
      expect(propose(session())).toMatchObject({ parked: true });
      expect(stop).toHaveBeenCalledOnce();
      expect(existsSync(path)).toBe(false);
      expect(snapshotSkills(home)).toEqual([]);
      const { card, url } = await approval();
      expect(card.operationTool).toBe('propose_skill');
      expect(JSON.parse(card.payloadPreview)).toMatchObject({ target: `skills/${name}/SKILL.md`, before: '', after: content });
      await expect(api(url, { decision: 'approved' })).resolves.toHaveProperty('status', 409);
      const approve = () => api(url, { decision: 'approved', expectedPayloadDigest: card.payloadDigest });
      const responses = await Promise.all([approve(), approve()]);
      expect(responses.map(result => result.status).sort()).toEqual([200, 409]);
      expect(dispatch).toHaveBeenCalledOnce();
      const { resumedRunId } = await responses.find(result => result.ok)!.json();
      expect(tasks.claimQueuedRun(task.id, resumedRunId)).toBe(true);
      expect(runApproved(resumedRunId)).toContain('已执行');
      expect(runApproved(resumedRunId)).toContain('已执行');
      expect(readFileSync(path, 'utf8')).toBe(content);
      expect(snapshotSkills(home)[0]).toMatchObject({ name, text: content });
      expect(ops.getKv(workspaceEditTicketKey(resumedRunId))).toMatchObject({ state: 'applied' });
      expect(tasks.listAuditByTask(task.id).filter(entry => entry.entryType === 'workspace_edit_applied')).toHaveLength(1);
    });
  });

  it('preserves a new file and treats an interrupted claim as requiring review', async () => {
    await withFixture(async ({ path, root, tx, tasks, ops, task, session, propose, approval, api, runApproved }) => {
      expect(propose(session())).toMatchObject({ parked: true });
      const { card, url } = await approval();
      const { resumedRunId } = await (await api(url, { decision: 'approved', expectedPayloadDigest: card.payloadDigest })).json();
      expect(tasks.claimQueuedRun(task.id, resumedRunId)).toBe(true);
      mkdirSync(join(root, name));
      writeFileSync(path, 'user draft');
      expect(() => runApproved(resumedRunId)).toThrow('已变化');
      expect(readFileSync(path, 'utf8')).toBe('user draft');
      const key = workspaceEditTicketKey(resumedRunId);
      expect(ops.getKv(key)).toMatchObject({ state: 'not_executed' });
      ops.setKv(key, { approvalId: card.id, state: 'claimed' });
      recoverWorkspaceEditRuns(tx, ops, tasks);
      expect(ops.getKv(key)).toMatchObject({ state: 'unknown' });
      expect(() => runApproved(resumedRunId)).toThrow('无法自动重试');
    });
  });

  it('scopes reads to frozen files and requires an exact predecessor before staging an update', async () => {
    await withFixture(({ path, root, home, session, makeReadOnly }) => {
      mkdirSync(join(root, name));
      writeFileSync(path, content);
      mkdirSync(join(root, 'private-notes'));
      writeFileSync(join(root, 'private-notes', 'SKILL.md'), skill('Private.', 'private-notes', true));
      if (process.platform !== 'win32') symlinkSync(join(root, name), join(root, 'linked'));
      const files = snapshotSkills(home);
      expect(files.map(file => file.name)).toEqual([name]);
      const [entry] = files;
      const newContent = skill('Use the updated format.');
      const update = draftSkill(home, name, newContent, entry);
      entry.location = join(home, 'run-catalog', name, 'SKILL.md');
      const tools = session(files);
      const proposeUpdate = () => tools.run({ callId: randomUUID(), tool: 'propose_skill',
        args: { name, content: newContent, expectedVersion: entry.version } });
      expect(proposeUpdate()).toMatchObject({ ok: false, error: 'skill_version_required' });
      renameSync(path, path + '.old');
      writeFileSync(path, content);
      expect(() => installSkill(home, update, () => {})).toThrow('已变化');
      writeFileSync(path, newContent);
      const read = (location: string) => tools.run({ callId: randomUUID(), tool: 'read', args: { path: location } });
      expect(read(path)).toMatchObject({ ok: false, error: 'skill_not_granted' });
      expect(read(entry.location)).toMatchObject({ ok: true, data: { content, version: entry.version } });
      expect(snapshotSkills(home)[0]).toMatchObject({ text: newContent });
      expect(proposeUpdate()).toMatchObject({ ok: false, error: 'skill_target_changed' });
      makeReadOnly();
      expect(proposeUpdate()).toMatchObject({ ok: false, error: 'workspace_read_only' });
      expect(read(entry.location)).toMatchObject({ ok: true });
    });
  });

  it('rejects drafts that cannot appear in the next Pi catalogue, including delayed capacity conflicts', async () => {
    await withFixture(({ home, root }) => {
      expect(() => draftSkill(home, name, skill('内容', name, true), null)).toThrow('开启自动调用');
      expect(() => draftSkill(home, name, content.replace('\n---\n', '\n---invalid\n---\n'), null)).toThrow('UTF-8 正文');
      expect(() => draftSkill(home, name, content.replace('Preserve the three accepted rows.', ''), null)).toThrow('UTF-8 正文');
      const ready = draftSkill(home, name, content, null);
      for (let i = 47; i >= 0; i--) {
        const n = `fixture-${String(i).padStart(2, '0')}`;
        mkdirSync(join(root, n));
        writeFileSync(join(root, n, 'SKILL.md'), skill('Use the fixture process.', n));
      }
      expect(snapshotSkills(home).map(loaded => loaded.name)).toEqual(
        Array.from({ length: 48 }, (_, i) => `fixture-${String(i).padStart(2, '0')}`),
      );
      expect(() => installSkill(home, ready, () => {})).toThrow('上限');
      expect(() => draftSkill(home, name, content, null)).toThrow('上限');
    });
  });

  it('retains the existing catalogue when a subsequent create would exceed the scan limit', async () => {
    await withFixture(({ home, root }) => {
      const saved = draftSkill(home, name, content, null);
      installSkill(home, saved, () => {});
      const unused = 'new-summary';
      for (let i = 0; i < 255; i++) writeFileSync(join(root, `fixture-${i}`), '');
      expect(snapshotSkills(home)[0]?.name).toBe(name);
      expect(() => draftSkill(home, unused, skill('Prepare the summary.', unused), null)).toThrow('上限');
      expect(snapshotSkills(home)[0]?.name).toBe(name);
    });
  });

  it.skipIf(process.platform === 'win32')('hides a partially published hard link until a human checks and removes its staging entry', async () => {
    await withFixture(({ home, root, path }) => {
      const ready = draftSkill(home, name, content, null);
      const staging = join(root, '.pegas-skill-interrupted-fixture');
      mkdirSync(join(root, name));
      writeFileSync(staging, content);
      linkSync(staging, path);
      expect(snapshotSkills(home)).toEqual([]);
      expect(() => installSkill(home, ready, () => {})).toThrow('已变化');
      expect(readFileSync(staging, 'utf8')).toBe(readFileSync(path, 'utf8'));
      unlinkSync(staging);
      expect(snapshotSkills(home)[0]).toMatchObject({ name, text: content });
    });
  });

  it('does not resume a Pi Session with stale contents from a changed or removed Skill', async () => {
    await withFixture(async ({ home }) => {
      const id = 'fixture-session';
      const file = join(home, `2026-12-05_${id}.jsonl`);
      const binding = { protocol: 'openai-chat' as const, baseUrl: 'http://localhost', model: 'fixture',
        providerName: 'fixture', apiKey: '' };
      writeFileSync(file, [
        { type: 'session', id },
        { type: 'message', message: { role: 'toolResult', content: 'Old skill body' } },
      ].map(value => JSON.stringify(value)).join('\n') + '\n');
      const original = [{ name, version: 'previous' }];
      await recordPiSessionBinding(home, id, file, binding, original);
      await expect(findPiResumeFile(home, id, binding, original)).resolves.toBe(file);
      await expect(findPiResumeFile(home, id, binding, [{ name, version: 'changed' }])).resolves.toBeNull();
      await expect(findPiResumeFile(home, id, binding)).resolves.toBeNull();
    });
  });
});
