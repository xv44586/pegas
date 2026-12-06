import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { ContextAssembler } from '../server/src/domain/context-assembler.js';
import { RoleProfileLoader } from '../server/src/domain/profile-loader.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import type { ExecutionRequest, ExecutorAdapter, ExecutorHandle } from '../server/src/executor/adapter.js';
import { buildPiTaskPrompt, buildEnrichedPath } from '../server/src/executor/adapters/pi-rpc-input.js';
import { createPiRpcAdapter } from '../server/src/executor/adapters/pi-rpc-adapter.js';
import { piTaskDirectory } from '../server/src/executor/adapters/pi-rpc-session.js';
import { buildPiModelsJson } from '../server/src/executor/adapters/pi-model.js';
import { piWorkspaceTools } from '../server/src/executor/adapters/pi-workspace-extension.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import {
  detectBlockedOutcome,
  maybeConvertBlockedToIntervention,
  resolveExecutorStateDir,
} from '../server/src/executor/run-manager-helpers.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

import { createPiFixture } from './fixtures/pi-rpc-process.js';

const baseReq = {
  runId: 'run-1',
  taskId: 'task-1',
  workingDirectory: '/tmp',
  executorStateDir: '/tmp/pegas-test/executors/pi',
  llmBinding: {
    protocol: 'openai-chat' as const,
    providerName: 'Local Gateway',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '',
    model: 'deepseek-chat',
  },
  allocatedPorts: { api: 4320, web: 4321 },
  capabilityFilePath: '/tmp/cap.json',
  context: {
    userPreferences: '',
    projectSummary: null,
    nativeInstructionHints: [],
    secondaryReadOnlyPaths: [],
    taskBrief: 'list files in repo',
    attachments: [],
    upstreamDeliveries: [],
    tokenBreakdown: {
      systemPrompt: 0,
      manualAndPinned: 0,
      toolsAndMcp: 0,
      taskAndHistory: 10,
      toolResults: 0,
      userPreferences: 0,
      projectSummary: 0,
      taskBrief: 10,
      upstreamDeliveries: 0,
      total: 10,
      windowSize: 128000,
      compactAtTokens: 108800,
      cacheHitRatio: 0,
      source: 'estimated' as const,
    },
  },
  resumeSessionRef: null,
  allowedConnectionIds: [],
  managedToolsPath: '/tmp/tools',
  budgetLimits: { maxUsd: 5, maxToolSteps: 40 },
};

describe.skipIf(process.platform === 'win32')('V3 Pi RPC process contract', () => {
  it('starts only on event consumption, redacts output and preserves unknown prices', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-rpc-contract-'));
    try {
      const { binary, trace } = createPiFixture(root, 'complete');
      const adapter = createPiRpcAdapter(binary);
      expect(await adapter.healthCheck()).toEqual({ ok: true });
      const providerKey = randomUUID();
      const handle = await adapter.startRun({
        ...baseReq, workingDirectory: root, executorStateDir: root, llmBinding: { ...baseReq.llmBinding, apiKey: providerKey },
      });
      await vi.waitFor(() => expect(readFileSync(trace, 'utf8').trim().split('\n')).toHaveLength(1));
      const events = await Array.fromAsync(handle.events());
      const deltas = events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
      expect(deltas).toBe('[REDACTED_API_KEY]');
      expect(events.filter((e) => e.type !== 'text_delta')).toEqual([
        { type: 'session_bound', sessionRef: expect.any(String) },
        expect.objectContaining({ type: 'usage', inputTokens: 32, outputTokens: 7, cacheReadTokens: 10, estimatedCostUsd: undefined }),
        { type: 'completed', summary: 'Answer [REDACTED_API_KEY]' },
      ]);
      expect(JSON.stringify(events)).not.toContain('sk-');
      const messages = readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(messages[0]).toMatchObject({ args: expect.arrayContaining(['--no-tools', '--no-mcp']), hasProviderKey: true });
      expect(messages).toHaveLength(3);
      expect(messages.slice(1)).toEqual([{ type: 'get_state' }, { type: 'prompt' }]);
      expect(JSON.stringify(messages)).not.toContain(providerKey);
      expect(() => process.kill(handle.pgid, 0)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the same bundled CLI for version checks and RPC without PATH lookup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-bundled-rpc-'));
    try {
      const fixture = createPiFixture(root, 'complete');
      const cli = join(root, 'CLI entry.cjs');
      const script = readFileSync(fixture.binary, 'utf8').split('\n').slice(1).join('\n');
      writeFileSync(cli, "if (process.env.ELECTRON_RUN_AS_NODE !== '1') process.exit(9);\n" + script);
      const adapter = createPiRpcAdapter(process.execPath, cli);
      expect(await adapter.healthCheck()).toEqual({ ok: true });
      const handle = await adapter.startRun({ ...baseReq, workingDirectory: root, executorStateDir: root });
      const events = await Array.fromAsync(handle.events());
      expect(events.at(-1)).toMatchObject({ type: 'completed' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resumes only an intact session owned by the same task', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-rpc-resume-'));
    try {
      const { binary } = createPiFixture(root, 'complete');
      const adapter = createPiRpcAdapter(binary);
      const run = async (taskId: string, resumeSessionRef: string | null) => {
        const handle = await adapter.startRun({ ...baseReq, taskId, resumeSessionRef, workingDirectory: root, executorStateDir: root });
        const events = await Array.fromAsync(handle.events());
        expect(events.at(-1)).toMatchObject({ type: 'completed' });
        const session = events.find((event) => event.type === 'session_bound');
        if (!session) throw new Error('Fixture did not bind a session');
        return session.sessionRef;
      };
      const original = await run('task-same', null);
      expect(await run('task-same', original)).toBe(original);
      expect(await run('task-other', original)).not.toBe(original);
      const sessionDir = join(piTaskDirectory(root, 'task-same'), 'sessions');
      const file = readdirSync(sessionDir).find((name) => name.endsWith(`_${original}.jsonl`));
      if (!file) throw new Error('Fixture session file is missing');
      const filePath = join(sessionDir, file);
      const header = readFileSync(filePath, 'utf8').split('\n')[0];
      appendFileSync(filePath, '{"type":');
      expect(await run('task-same', original)).not.toBe(original);
      writeFileSync(filePath, `${header}\n{"type":"message","message":null}\n`);
      expect(await run('task-same', original)).not.toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('delivers a candidate run through HTTP with the masked role guidance and stores usage in SQLite', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-rpc-api-'));
    const { binary } = createPiFixture(root, 'complete');
    const config = loadConfig({ PEGAS_HOME: root, PEGAS_API_TOKEN: randomUUID(), PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: binary });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const projects = new ProjectRepository(tx);
    const registry = new ExecutorRegistry();
    registry.register(createPiRpcAdapter(binary));
    const settings = new SettingsService(ops, {
      PEGAS_LLM_MODEL: 'fixture', PEGAS_LLM_BASE_URL: 'http://127.0.0.1:1/v1', PEGAS_LLM_API_KEY: randomUUID(),
    }, 'pi');
    const sse = new SseHub();
    const context = new ContextAssembler(config.memoryDir, config.projectsDir, config.artifactsDir, new PrivacyMasker());
    const profiles = new RoleProfileLoader(config.homeDir);
    const manual = 'Begin the response with a short decision.';
    const pinned = 'The project is an inspection fixture.';
    const roleGuidance = 'Describe findings as a short inspection checklist.';
    const credential = 'AIza' + 'A'.repeat(35);
    const taskText = 'Return a benign fixture response.';
    writeFileSync(join(config.memoryDir, 'manual.md'), manual);
    writeFileSync(join(config.memoryDir, 'pinned.md'), pinned);
    writeFileSync(join(profiles.profilesDir, 'general.md'), [
      '---', 'id: general', 'description: Edited role fixture', 'maxSteps: 3', 'maxDepth: 1',
      'allowedTools: [legacy_tool_fixture]', '---',
      roleGuidance, 'Accidental fixture credential: ' + credential,
    ].join('\n'));
    const runManager = new RunManager({
      stores: { projects, tasks, ops, settings, profiles },
      runtime: { config, executors: registry, contextAssembler: context },
      control: { sse },
    });
    const { server } = createApiServer({ config, tx, tasks, ops, projects, executors: registry, sse, settings, runManager });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'task', text: taskText }),
      });
      expect(response.status).toBe(201);
      const { task } = await response.json() as { task: { id: string } };
      await vi.waitFor(() => expect(tasks.getTask(task.id)?.status).toBe('completed'));
      const runs = tasks.listRunsByTask(task.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: 'succeeded', executorSessionRef: expect.any(String) });
      const saved = runs[0]!;
      const stateDir = resolveExecutorStateDir(config.executorsDir, 'pi', null);
      const sessionDir = join(piTaskDirectory(stateDir, task.id), 'sessions');
      const session = readFileSync(join(sessionDir, `fixture_${saved.executorSessionRef}.jsonl`), 'utf8').trim().split('\n');
      const prompt: string = JSON.parse(session[1]!).message.content;
      const snapshot = readFileSync(saved.contextSnapshotPath!, 'utf8');
      expect(snapshot).toContain(roleGuidance);
      expect(prompt).toContain('## Worker Role Guidance\nFollow the user manual first.');
      expect(prompt).toContain(roleGuidance);
      expect(prompt).toContain('[REDACTED_GOOGLE_API_KEY]');
      expect(prompt).not.toMatch(/legacy_tool_fixture|maxSteps|maxDepth/);
      expect(prompt).not.toContain(credential);
      expect(snapshot).not.toContain(credential);
      expect(prompt).toContain(`## User Task Input\n${taskText}`);
      expect(prompt.startsWith(`## User Manual (manual.md)\n${manual}`)).toBe(true);
      expect(prompt).toContain(`## Pinned User Memory (pinned.md)\n${pinned}`);
      expect(prompt.indexOf(pinned)).toBeLessThan(prompt.indexOf(roleGuidance));
      expect(tasks.listTimelineEvents().filter((event) => event.taskId === task.id && event.kind === 'delivery_card')).toHaveLength(1);
      expect(tx.db.prepare('SELECT input_tokens, output_tokens, estimated_cost_usd FROM usage_records WHERE run_id = ?').all(runs[0]!.id))
        .toEqual([{ input_tokens: 32, output_tokens: 7, estimated_cost_usd: null }]);
      expect(runManager.activeCount()).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['truncated', 'exit-early'] as const)('does not publish a completed run after %s', async (outcome) => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-rpc-incomplete-'));
    try {
      const { binary } = createPiFixture(root, outcome);
      const adapter = createPiRpcAdapter(binary);
      const handle = await adapter.startRun({ ...baseReq, workingDirectory: root, executorStateDir: root });
      const events = await Array.fromAsync(handle.events());
      expect(events.at(-1)).toMatchObject({ type: 'failed' });
      expect(events).not.toContainEqual(expect.objectContaining({ type: 'completed' }));
      expect(() => process.kill(handle.pgid, 0)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves a confirmed unsent steer before reporting an unusable final reply', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-rpc-deferred-steer-'));
    try {
      const { binary } = createPiFixture(root, 'defer-then-fail');
      const handle = await createPiRpcAdapter(binary).startRun({
        ...baseReq, workingDirectory: root, executorStateDir: root, steeringEvidence: true,
        capabilityFilePath: join(root, 'fixture-capability.json'),
      });
      const events = Array.fromAsync(handle.events());
      try {
        await vi.waitFor(() => handle.steer('Check one more result', 'ev-deferred-steer'));
        expect((await events).slice(-2)).toEqual([
          { type: 'steer_deferred', eventIds: ['ev-deferred-steer'] },
          expect.objectContaining({ type: 'failed' }),
        ]);
      } finally {
        await handle.cancel();
        await events;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('masks multi-token Bearer/Basic auth and multi-line PEM private keys across streaming chunks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-rpc-secret-stream-'));
    try {
      const binary = join(root, 'pi-secret-stream');
      writeFileSync(binary, `#!/usr/bin/env node
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.7.0'); process.exit(0); }
const sessionId = randomUUID();
const sessionFile = join(args[args.indexOf('--session-dir') + 1], 'secret_' + sessionId + '.jsonl');
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const { id, type } = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (type === 'get_state') {
      emit({ type: 'response', id, command: type, success: true, data: { sessionId, sessionFile } });
    } else if (type === 'prompt') {
      emit({ type: 'response', id, command: type, success: true, data: { disposition: 'started' } });
      writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: sessionId }) + '\\n');
      const chunks = [
        'Header: Bea',
        'rer ',
        'mySecretToken1234567890 ',
        'and Basic ',
        'dXNlcjpwYXNzMTIzNDU2Nzg=\\n',
        'Key:\\n----',
        '-BEGIN RSA PRIVATE KEY-----\\n',
        'MIIEowIBAAKCAQEAsecretline1\\n',
        'secondLineOfBase64Secret\\n',
        '-----END RSA PRIVATE KEY-----\\n',
        'Done.',
      ];
      for (const delta of chunks) {
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
      }
      emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: chunks.join('') }] } });
      emit({ type: 'agent_settled', aborted: false });
    }
  }
});
`, { mode: 0o700 });
      const handle = await createPiRpcAdapter(binary).startRun({ ...baseReq, workingDirectory: root, executorStateDir: root });
      const events = await Array.fromAsync(handle.events());
      const deltas = events.filter((e) => e.type === 'text_delta').map((e) => e.text);
      const joined = deltas.join('');
      for (const piece of [...deltas, JSON.stringify(events)]) {
        expect(piece).not.toContain('mySecretToken1234567890');
        expect(piece).not.toContain('dXNlcjpwYXNzMTIzNDU2Nzg=');
        expect(piece).not.toContain('MIIEowIBAAKCAQEAsecretline1');
        expect(piece).not.toContain('secondLineOfBase64Secret');
      }
      expect(joined).toContain('Bearer [REDACTED_AUTH]');
      expect(joined).toContain('Basic [REDACTED_AUTH]');
      expect(joined).toContain('[REDACTED_PRIVATE_KEY]');
      expect(joined).toContain('Done.');
      expect(events.at(-1)).toMatchObject({ type: 'completed' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resets idle timeout on active RPC streams and kills stalled runs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-rpc-idle-timeout-'));
    try {
      const makeSlowFixture = (name: string, mode: 'active' | 'stalled') => {
        const binary = join(root, name);
        writeFileSync(binary, `#!/usr/bin/env node
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.8.2'); process.exit(0); }
const sessionId = randomUUID();
const sessionFile = join(args[args.indexOf('--session-dir') + 1], 'slow_' + sessionId + '.jsonl');
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const { id, type } = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (type === 'get_state') {
      emit({ type: 'response', id, command: type, success: true, data: { sessionId, sessionFile } });
    } else if (type === 'prompt') {
      emit({ type: 'response', id, command: type, success: true, data: { disposition: 'started' } });
      writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: sessionId }) + '\\n');
      if (${JSON.stringify(mode)} === 'stalled') {
        setTimeout(() => {}, 10000);
        return;
      }
      let count = 0;
      const timer = setInterval(() => {
        count += 1;
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'step ' + count + ' ' } });
        if (count >= 5) {
          clearInterval(timer);
          emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'streamed ok' }] } });
          emit({ type: 'agent_settled', aborted: false });
        }
      }, 220);
    }
  }
});
`, { mode: 0o700 });
        return binary;
      };

      const activeBinary = makeSlowFixture('pi-active', 'active');
      const activeAdapter = createPiRpcAdapter(activeBinary, undefined, { idleTimeoutMs: 800 });
      expect(await activeAdapter.healthCheck()).toEqual({ ok: true });
      const activeHandle = await activeAdapter.startRun({ ...baseReq, workingDirectory: root, executorStateDir: root });
      const activeEvents = await Array.fromAsync(activeHandle.events());
      expect(activeEvents.at(-1)).toEqual({ type: 'completed', summary: 'streamed ok' });

      const stalledBinary = makeSlowFixture('pi-stalled', 'stalled');
      const stalledAdapter = createPiRpcAdapter(stalledBinary, undefined, { idleTimeoutMs: 250 });
      const stalledHandle = await stalledAdapter.startRun({ ...baseReq, workingDirectory: root, executorStateDir: root });
      const stalledEvents = await Array.fromAsync(stalledHandle.events());
      expect(stalledEvents.at(-1)).toMatchObject({ type: 'failed' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('yields tool_start immediately before tool_execution_end arrives', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-rpc-tool-start-'));
    try {
      const binary = join(root, 'pi-tool-immediate');
      writeFileSync(binary, `#!/usr/bin/env node
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.7.0'); process.exit(0); }
const agentDir = args[args.indexOf('--agent-dir') + 1];
const sessionId = randomUUID();
const sessionFile = join(args[args.indexOf('--session-dir') + 1], 'tool_' + sessionId + '.jsonl');
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const { id, type } = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (type === 'get_state') {
      writeFileSync(join(agentDir, 'pegas-workspace-ready.json'), JSON.stringify(${JSON.stringify([...piWorkspaceTools(false)].sort())}));
      emit({ type: 'response', id, command: type, success: true, data: { sessionId, sessionFile } });
    } else if (type === 'prompt') {
      emit({ type: 'response', id, command: type, success: true, data: { disposition: 'started' } });
      writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: sessionId }) + '\\n');
      emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'read_file' });
      setTimeout(() => {
        emit({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'read_file' });
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'read done' }] } });
        emit({ type: 'agent_settled', aborted: false });
      }, 150);
    }
  }
});
`, { mode: 0o700 });
      const handle = await createPiRpcAdapter(binary).startRun({
        ...baseReq,
        workingDirectory: root,
        executorStateDir: root,
        workspaceToolReceipt: () => ({ toolName: 'read_file', ok: true, outputPreview: 'ok' }),
      });
      const iter = handle.events()[Symbol.asyncIterator]();
      const first = await iter.next();
      expect(first.value).toMatchObject({ type: 'session_bound' });
      const startedAt = Date.now();
      const second = await iter.next();
      const toolStartAt = Date.now();
      expect(second.value).toMatchObject({ type: 'tool_start', callId: 'call-1', toolName: 'read_file' });
      const third = await iter.next();
      const toolEndAt = Date.now();
      expect(third.value).toMatchObject({ type: 'tool_end', callId: 'call-1', ok: true });
      expect(toolEndAt - toolStartAt).toBeGreaterThanOrEqual(80);
      expect(toolStartAt - startedAt).toBeLessThan(toolEndAt - startedAt);
      const rest: unknown[] = [];
      for await (const ev of { [Symbol.asyncIterator]: () => iter }) rest.push(ev);
      expect(rest.at(-1)).toEqual({ type: 'completed', summary: 'read done' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('starts Pi RPC runs for anthropic and gemini protocols, validates authMode, and reports >= 1.7.0 (1.x) on healthCheck mismatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-rpc-multiprotocol-'));
    try {
      const inspectLog = join(root, 'inspect.jsonl');
      const binary = join(root, 'pi-multi');
      writeFileSync(binary, `#!/usr/bin/env node
const { randomUUID } = require('node:crypto');
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(process.env.FAKE_PI_VERSION || '1.7.0'); process.exit(0); }
const agentDir = args[args.indexOf('--agent-dir') + 1];
const modelsJson = JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf8'));
appendFileSync(${JSON.stringify(inspectLog)}, JSON.stringify({
  provider: args[args.indexOf('--provider') + 1],
  anthropicKey: process.env.ANTHROPIC_API_KEY,
  geminiKey: process.env.GEMINI_API_KEY,
  modelsJson,
}) + '\\n');
const sessionId = randomUUID();
const sessionFile = join(args[args.indexOf('--session-dir') + 1], 'multi_' + sessionId + '.jsonl');
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const { id, type } = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (type === 'get_state') {
      emit({ type: 'response', id, command: type, success: true, data: { sessionId, sessionFile } });
    } else if (type === 'prompt') {
      emit({ type: 'response', id, command: type, success: true, data: { disposition: 'started' } });
      writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: sessionId }) + '\\n');
      emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'protocol ok' }] } });
      emit({ type: 'agent_settled', aborted: false });
    }
  }
});
`, { mode: 0o700 });

      const adapter = createPiRpcAdapter(binary);
      const anthropicHandle = await adapter.startRun({
        ...baseReq,
        workingDirectory: root,
        executorStateDir: root,
        llmBinding: {
          protocol: 'anthropic',
          providerName: 'Anthropic',
          baseUrl: 'http://127.0.0.1:3425/v1',
          apiKey: 'anth-key',
          authMode: 'x-api-key',
          model: 'claude-sonnet-4-5',
        },
      });
      expect((await Array.fromAsync(anthropicHandle.events())).at(-1)).toEqual({ type: 'completed', summary: 'protocol ok' });

      const geminiHandle = await adapter.startRun({
        ...baseReq,
        workingDirectory: root,
        executorStateDir: root,
        llmBinding: {
          protocol: 'gemini',
          providerName: 'Gemini',
          baseUrl: 'http://127.0.0.1:3425',
          apiKey: 'gem-key',
          authMode: 'x-goog-api-key',
          customHeaders: { 'x-proxy-route': 'v3' },
          model: 'gemini-2.5-pro',
        },
      });
      expect((await Array.fromAsync(geminiHandle.events())).at(-1)).toEqual({ type: 'completed', summary: 'protocol ok' });

      const records = readFileSync(inspectLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(records[0]).toMatchObject({ provider: 'anthropic', anthropicKey: 'anth-key' });
      expect(records[1]).toMatchObject({
        provider: 'google',
        geminiKey: 'gem-key',
        modelsJson: { providers: { google: { headers: { 'x-proxy-route': 'v3' } } } },
      });

      await expect(adapter.startRun({
        ...baseReq,
        workingDirectory: root,
        executorStateDir: root,
        llmBinding: { ...baseReq.llmBinding, protocol: 'openai-chat', authMode: 'x-api-key' },
      })).rejects.toThrow('does not support authMode');

      const oldBinary = join(root, 'pi-old');
      writeFileSync(oldBinary, '#!/usr/bin/env node\nconsole.log("1.6.9");\n', { mode: 0o700 });
      expect(await createPiRpcAdapter(oldBinary).healthCheck()).toEqual({
        ok: false,
        detail: 'V3 Pi RPC requires Pi >= 1.7.0 (1.x).',
      });
      const majorBinary = join(root, 'pi-v2');
      writeFileSync(majorBinary, '#!/usr/bin/env node\nconsole.log("2.0.0");\n', { mode: 0o700 });
      expect(await createPiRpcAdapter(majorBinary).healthCheck()).toEqual({
        ok: false,
        detail: 'V3 Pi RPC requires Pi >= 1.7.0 (1.x).',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Pi RPC input and shared Run behavior', () => {
  it('enriches PATH with the current Node directory and preserves the original path', () => {
    const path = buildEnrichedPath('/usr/bin');
    expect(path).toContain('.local/bin');
    expect(path).toContain(dirname(process.execPath));
    expect(path).toContain('/usr/bin');
  });

  it('keeps Pi state separate by project and passes prior task deliveries to the prompt', () => {
    const executors = join('/home/u', '.pegas', 'executors');
    expect(resolveExecutorStateDir(executors, 'pi', 'proj-a')).toBe(join(executors, 'pi', 'project-proj-a'));
    expect(resolveExecutorStateDir(executors, 'pi', 'proj-b')).toBe(join(executors, 'pi', 'project-proj-b'));
    expect(resolveExecutorStateDir(executors, 'pi', null)).toBe(join(executors, 'pi', 'standalone'));
    expect(buildPiTaskPrompt(baseReq.context)).toBe(baseReq.context.taskBrief);
    const prompt = buildPiTaskPrompt({
      ...baseReq.context,
      upstreamDeliveries: [{ taskId: 'task-prev', title: '实现附件菜单', summary: '附带交付说明。', artifactPaths: ['delivery.md'] }],
    });
    expect(prompt).toContain('上游 / 前序任务交付上下文');
    expect(prompt).toContain('附带交付说明。');
    expect(prompt).toContain('delivery.md');
  });

  it('generates private models.json from the standard provider binding', () => {
    const openai = buildPiModelsJson(baseReq.llmBinding);
    expect(openai).toMatchObject({ providers: { openai: {
      baseUrl: 'http://127.0.0.1:3425/v1', api: 'openai-completions', apiKey: '$OPENAI_API_KEY', models: [{ id: 'deepseek-chat' }],
    } } });
    const anthropic = buildPiModelsJson({
      ...baseReq.llmBinding, protocol: 'anthropic', providerName: 'Anthropic', model: 'claude-sonnet-4-5',
    });
    expect(anthropic).toMatchObject({ providers: { anthropic: {
      baseUrl: 'http://127.0.0.1:3425', api: 'anthropic-messages', apiKey: '$ANTHROPIC_API_KEY',
    } } });
    const withHeaders = buildPiModelsJson({
      ...baseReq.llmBinding, protocol: 'gemini', providerName: 'Gemini', model: 'gemini-2.5-pro',
      customHeaders: { 'x-proxy-route': 'v3' },
    });
    expect(withHeaders).toMatchObject({ providers: { google: {
      api: 'google-generative-ai', apiKey: '$GEMINI_API_KEY', headers: { 'x-proxy-route': 'v3' },
    } } });
    expect(() => buildPiModelsJson({
      ...baseReq.llmBinding, customHeaders: { 'x-test': 'ok\r\nX-Injected: 1' },
    })).toThrow('Invalid custom header value');
    expect(() => buildPiModelsJson({
      ...baseReq.llmBinding, customHeaders: { 'bad header': '1' },
    })).toThrow('Invalid custom header name');
    for (const forbidden of ['Authorization', 'Host', 'Content-Length', 'Connection', 'Transfer-Encoding', 'x-api-key']) {
      expect(() => buildPiModelsJson({
        ...baseReq.llmBinding, customHeaders: { [forbidden]: 'value' },
      })).toThrow('Forbidden custom header');
    }
  });

  it('recognizes blocking status without treating historical mentions as new requests', () => {
    expect(detectBlockedOutcome('BLOCKED: 缺少测试账号，请补充后继续。')?.reason).toBe('缺少测试账号，请补充后继续。');
    expect(detectBlockedOutcome('**状态：`BLOCKED`**\n需要你先确认使用哪个分支。')?.reason).toBe('需要你先确认使用哪个分支。');
    expect(detectBlockedOutcome('需要人工介入：请登录 VPN 后点继续。')?.reason).toBe('请登录 VPN 后点继续。');
    expect(detectBlockedOutcome('DONE: 已完成重构，其中旧逻辑曾被 blocked 状态卡住，现已修复。')).toBeNull();
    expect(detectBlockedOutcome('已修复完所有问题，之前提示的 blocked 报错已消除。')).toBeNull();
    expect(maybeConvertBlockedToIntervention('BLOCKED: 缺少 API key')?.actionKind).toBe('human_intervention');
  });

  it('parks and resumes a legacy human-intervention record through the approval API', async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), 'pegas-blocked-'));
    try {
      const home = join(wsRoot, 'home');
      mkdirSync(home, { recursive: true });
      const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'blk-tok', PEGAS_PORT: '0' });
      const tx = new TransactionManager(config.dbPath);
      const masker = new PrivacyMasker();
      const projects = new ProjectRepository(tx);
      const tasks = new TaskRepository(tx, masker);
      const ops = new OpsRepository(tx);
      const settings = new SettingsService(ops, config);
      const sse = new SseHub();

      const seenBriefs: string[] = [];
      let callCount = 0;
      const fakeExec: ExecutorAdapter = {
        id: 'mock',
        async healthCheck() { return { ok: true }; },
        async startRun(req: ExecutionRequest): Promise<ExecutorHandle> {
          callCount += 1;
          seenBriefs.push(req.context.taskBrief);
          const round = callCount;
          return {
            pgid: null,
            async *events() {
              if (round === 1) {
                yield { type: 'completed', summary: 'BLOCKED: 缺少目标路径，请告诉我仓库实际目录。' };
              } else {
                yield { type: 'completed', summary: '已收到补充路径，附件菜单改造已完成。' };
              }
            },
            async steer() {},
            async resolveApproval() {},
            async cancel() {},
          };
        },
      };
      const executors = new ExecutorRegistry();
      executors.register(fakeExec);
      const runManager = new RunManager({
        stores: { projects, tasks, ops, settings },
        runtime: { config, executors },
        control: { sse },
      });
      const { server } = createApiServer({ config, tx, projects, tasks, ops, settings, executors, runManager, sse });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const auth = { authorization: 'Bearer blk-tok', 'content-type': 'application/json' };
      try {
        const now = new Date().toISOString();
        tasks.insertTask({
          id: 'task-blk-1', projectId: null, title: '改造附件菜单', intent: '改造附件菜单', clarifiedGoal: null,
          workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
          executorId: 'mock', status: 'running', mergedAt: null, reopenedCount: 0,
          upstreamTaskIds: [], activeRunId: 'run-blk-1', createdAt: now, updatedAt: now,
        });
        await runManager.startRun(tasks.getTask('task-blk-1')!, 'run-blk-1', '实现附件菜单');

        // Must NOT be marked completed or emit a delivery_card; must park as human_intervention
        expect(tasks.getTask('task-blk-1')?.status).toBe('waiting_approval');
        expect(tasks.listTimelineEvents(20).filter((e) => e.kind === 'delivery_card')).toHaveLength(0);
        const pending = ops.listPendingApprovals();
        expect(pending).toHaveLength(1);
        expect(pending[0]?.actionKind).toBe('human_intervention');
        expect(pending[0]?.decisionContext?.background).toContain('缺少目标路径');

        // Human supplies note & resumes via HTTP POST /v1/approvals/:id/resolve
        const res = await fetch(`http://127.0.0.1:${port}/v1/approvals/${pending[0]!.id}/resolve`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ decision: 'approved', note: '仓库已移到 /tmp/my-pegas' }),
        });
        expect(res.status).toBe(200);
        for (let i = 0; i < 40; i += 1) {
          if (tasks.getTask('task-blk-1')?.status === 'completed') break;
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(tasks.getTask('task-blk-1')?.status).toBe('completed');
        expect(seenBriefs[1]).toContain('仓库已移到 /tmp/my-pegas');
        expect(tasks.listTimelineEvents(20).filter((e) => e.kind === 'delivery_card')).toHaveLength(1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        tx.close();
      }
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });
});
