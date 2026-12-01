import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import type { ExecutionRequest, ExecutorAdapter, ExecutorEvent, ExecutorHandle } from '../server/src/executor/adapter.js';
import { buildCliTaskPrompt, buildEnrichedPath, CliSubprocessAdapter } from '../server/src/executor/adapters/cli-subprocess-adapter.js';
import { createClaudeCodeAdapter, parseClaudeCodeJsonLine } from '../server/src/executor/adapters/claude-code-adapter.js';
import { createCodexAdapter, parseCodexJsonLine } from '../server/src/executor/adapters/codex-adapter.js';
import { buildDshLlmPatchYaml, createDshAdapter, detectDshSandboxBlock, parseDshJsonLine, postProcessDshEvent } from '../server/src/executor/adapters/dsh-adapter.js';
import { buildPiModelsJson, createPiAdapter, parsePiJsonLine } from '../server/src/executor/adapters/pi-adapter.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import {
  detectBlockedOutcome,
  maybeConvertBlockedToIntervention,
  parseApprovalGrantPayload,
  resolveExecutorStateDir,
} from '../server/src/executor/run-manager-helpers.js';
import { RunManager } from '../server/src/executor/run-manager.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const baseReq = {
  runId: 'run-1',
  taskId: 'task-1',
  workingDirectory: '/tmp',
  executorStateDir: '/tmp/pegas-test/executors/dsh',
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

describe('CLI adapters (standard protocol routing + ~/.pegas/executors isolation)', () => {
  it('enriches PATH with ~/.local/bin and current Node bin dir', () => {
    const p = buildEnrichedPath('/usr/bin');
    expect(p).toContain('.local/bin');
    expect(p).toContain('/usr/bin');
  });

  it('patches built-in llm-pi-ai with standard openai/anthropic provider and parses final event', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-dsh-test-'));
    try {
      const req = { ...baseReq, executorStateDir: tmp };
      const dsh = createDshAdapter();
      const profile = dsh.getProfile();
      profile.prepareRuntime?.(req);

      const patchPath = join(tmp, 'llm.patch.yml');
      const yaml = readFileSync(patchPath, 'utf-8');
      expect(yaml).toContain('- id: llm-pi-ai');
      expect(yaml).toContain('      openai:');
      expect(yaml).toContain('apiKeyEnv: OPENAI_API_KEY');
      expect(yaml).toContain('baseURL: "http://127.0.0.1:3425/v1"');
      expect(yaml).toContain('- id: agent-default-model');
      expect(yaml).toContain('provider: openai');
      expect(yaml).toContain('model: "deepseek-chat"');

      const args = profile.buildArgs(req);
      expect(args).toEqual([
        '--profile', 'headless',
        '--patch', patchPath,
        '--json',
        '--approval-policy', 'ask',
        'list files in repo',
      ]);

      const env: NodeJS.ProcessEnv = {
        all_proxy: 'socks5://127.0.0.1:7890',
        https_proxy: 'http://127.0.0.1:7890',
        DEEPSEEK_API_KEY: 'sk-global-wrong',
      };
      profile.envAdjust?.(env, req);
      expect(env.all_proxy).toBeUndefined();
      expect(env.DSH_HOME).toBe(tmp);
      expect(env.DEEPSEEK_API_KEY).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBe('local-gateway');

      const anthropicYaml = buildDshLlmPatchYaml({
        protocol: 'anthropic',
        providerName: 'Anthropic Gateway',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'sk-ant',
        model: 'claude-sonnet-4-5',
      });
      expect(anthropicYaml).toContain('      anthropic:');
      expect(anthropicYaml).toContain('apiKeyEnv: ANTHROPIC_API_KEY');
      expect(anthropicYaml).toContain('baseURL: "http://127.0.0.1:3425"');
      expect(anthropicYaml).toContain('provider: anthropic');

      expect(parseDshJsonLine('{"type":"final","sessionId":"s-1","text":"内存剩余 12GB"}')).toEqual({
        type: 'completed',
        summary: '内存剩余 12GB',
      });
      expect(parseDshJsonLine('{"type":"final","reason":{"kind":"error","error":{"code":"NO_ADAPTER","message":"bad"}}}')).toEqual({
        type: 'failed',
        error: 'NO_ADAPTER: bad',
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('generates pi private models.json using standard openai/anthropic provider keys', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pegas-pi-test-'));
    try {
      const pi = createPiAdapter();
      const piReq = { ...baseReq, executorStateDir: tmp, resumeSessionRef: 'sess-9' };
      pi.getProfile().prepareRuntime?.(piReq);

      const modelsJson = JSON.parse(readFileSync(join(tmp, 'agent', 'models.json'), 'utf-8')) as {
        providers: { openai: { baseUrl: string; api: string; apiKey: string; models: Array<{ id: string }> } };
      };
      expect(modelsJson.providers.openai.baseUrl).toBe('http://127.0.0.1:3425/v1');
      expect(modelsJson.providers.openai.api).toBe('openai-completions');
      expect(modelsJson.providers.openai.apiKey).toBe('$OPENAI_API_KEY');
      expect(modelsJson.providers.openai.models[0]?.id).toBe('deepseek-chat');

      const args = pi.getProfile().buildArgs(piReq);
      expect(args).toContain('--provider');
      expect(args).toContain('openai');
      expect(args).toContain('--model');
      expect(args).toContain('deepseek-chat');
      expect(args.slice(-2)).toEqual(['--', 'list files in repo']);

      const anth = buildPiModelsJson({
        protocol: 'anthropic',
        providerName: 'Anthropic',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'k',
        model: 'claude-sonnet-4-5',
      }) as { providers: { anthropic: { baseUrl: string; api: string; apiKey: string } } };
      expect(anth.providers.anthropic.baseUrl).toBe('http://127.0.0.1:3425');
      expect(anth.providers.anthropic.api).toBe('anthropic-messages');
      expect(anth.providers.anthropic.apiKey).toBe('$ANTHROPIC_API_KEY');

      expect(parsePiJsonLine('{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"final answer"}]}]}')).toEqual({
        type: 'completed',
        summary: 'final answer',
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('isolates executor state per project, converts dsh sandbox blocks into Pegas approval cards, and passes --add-dir on resume', () => {
    const wsRoot = mkdtempSync(join(tmpdir(), 'pegas-ws-'));
    const repoDir = join(wsRoot, 'pegas');
    const worktreesDir = join(wsRoot, 'worktrees');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(worktreesDir, { recursive: true });
    try {
      // 1. Per-project executor state isolation (separate from global and across projects)
      expect(resolveExecutorStateDir('/home/u/.pegas/executors', 'dsh', 'proj-a')).toBe('/home/u/.pegas/executors/dsh/project-proj-a');
      expect(resolveExecutorStateDir('/home/u/.pegas/executors', 'dsh', 'proj-b')).toBe('/home/u/.pegas/executors/dsh/project-proj-b');
      expect(resolveExecutorStateDir('/home/u/.pegas/executors', 'dsh', null)).toBe('/home/u/.pegas/executors/dsh/standalone');

      // 2. Sandbox refusal in headless dsh converts into approval_needed with 3-sec decisionContext & grantedDirs payload
      const blockedText = 'BLOCKED: 当前沙箱只允许写入主仓库，创建 ../worktrees/rt-06-attachment-menu 时被拒绝；本会话又禁用了权限审批。';
      const detected = detectDshSandboxBlock(blockedText, repoDir);
      expect(detected).not.toBeNull();
      expect(detected?.requestedDirs).toContain(worktreesDir);

      const req = { ...baseReq, workingDirectory: repoDir, executorStateDir: join(wsRoot, 'state') };
      const converted = postProcessDshEvent({ type: 'completed', summary: blockedText }, req);
      expect(converted.type).toBe('approval_needed');
      if (converted.type === 'approval_needed') {
        expect(converted.decisionContext?.decision).toContain(worktreesDir);
        const { grantedDirs } = parseApprovalGrantPayload(converted.payloadPreview);
        expect(grantedDirs).toContain(worktreesDir);

        // 3. On approval resume with grantedDirs, dsh args include --permission-mode workspace-write --add-dir <worktreesDir>
        const dsh = createDshAdapter();
        const resumeArgs = dsh.getProfile().buildArgs({ ...req, grantedDirs, resumeSessionRef: 'sess-77' });
        expect(resumeArgs).toContain('--session-id');
        expect(resumeArgs).toContain('sess-77');
        expect(resumeArgs).toContain('--permission-mode');
        expect(resumeArgs).toContain('workspace-write');
        expect(resumeArgs).toContain('--add-dir');
        expect(resumeArgs).toContain(worktreesDir);

        // 4. In workspace_auto mode, sibling ../worktrees is automatically added
        const autoArgs = dsh.getProfile().buildArgs({ ...req, approvalPolicy: 'workspace_auto' });
        expect(autoArgs).toContain('--add-dir');
        expect(autoArgs).toContain(worktreesDir);
        expect(autoArgs).toContain('--approval-policy');
        expect(autoArgs).toContain('never');

        // 5. Upstream deliveries are injected into dsh & pi CLI prompts (never dropped)
        expect(buildCliTaskPrompt(req.context)).toBe(req.context.taskBrief);
        const withUpstream = {
          ...req,
          context: {
            ...req.context,
            taskBrief: '那你帮我把这个需求加一下',
            upstreamDeliveries: [{
              taskId: 'task-prev',
              title: '实现附件菜单',
              summary: '后端尚无浏览 Gmail、飞书连接器内容接口，需要后续打通。',
              artifactPaths: [],
            }],
          },
        };
        const dshUpArgs = dsh.getProfile().buildArgs(withUpstream);
        const dshPrompt = dshUpArgs[dshUpArgs.length - 1]!;
        expect(dshPrompt).toContain('上游 / 前序任务交付上下文');
        expect(dshPrompt).toContain('浏览 Gmail、飞书连接器内容接口');
        const piUpArgs = createPiAdapter().getProfile().buildArgs(withUpstream);
        expect(piUpArgs[piUpArgs.length - 1]).toContain('浏览 Gmail、飞书连接器内容接口');
      }
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });

  it('applies postProcessEvent on exit-0 fallback completed output and converts non-permission BLOCKED reports into human_intervention', async () => {
    // 1. Unit checks for detectBlockedOutcome (positive & negative)
    expect(detectBlockedOutcome('BLOCKED: 缺少测试账号，请补充后继续。')?.reason).toBe('缺少测试账号，请补充后继续。');
    expect(detectBlockedOutcome('**状态：`BLOCKED`**\n需要你先确认使用哪个分支。')?.reason).toBe('需要你先确认使用哪个分支。');
    expect(detectBlockedOutcome('需要人工介入：请登录 VPN 后点继续。')?.reason).toBe('请登录 VPN 后点继续。');
    expect(detectBlockedOutcome('DONE: 已完成重构，其中旧逻辑曾被 blocked 状态卡住，现已修复。')).toBeNull();
    expect(detectBlockedOutcome('已修复完所有问题，之前提示的 blocked 报错已消除。')).toBeNull();
    expect(maybeConvertBlockedToIntervention('BLOCKED: 缺少 API key')?.actionKind).toBe('human_intervention');

    // 2. Subprocess exit-0 fallback (no terminal JSON event) still invokes postProcessEvent
    const wsRoot = mkdtempSync(join(tmpdir(), 'pegas-cli-fb-'));
    const repoDir = join(wsRoot, 'pegas');
    const worktreesDir = join(wsRoot, 'worktrees');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(worktreesDir, { recursive: true });
    try {
      const adapter = new CliSubprocessAdapter({
        id: 'dsh',
        binary: process.execPath,
        buildArgs: () => [
          '-e',
          'console.log("BLOCKED: 当前沙箱只允许写入主仓库，创建 ../worktrees/demo 时被拒绝；本会话禁用了权限审批。")',
        ],
        parseLine: (line) => ({ type: 'text_delta', text: line }),
        postProcessEvent: postProcessDshEvent,
      });
      const handle = await adapter.startRun({ ...baseReq, workingDirectory: repoDir, executorStateDir: join(wsRoot, 'st') });
      const events: ExecutorEvent[] = [];
      for await (const ev of handle.events()) events.push(ev);
      const approvalEv = events.find((e) => e.type === 'approval_needed');
      expect(approvalEv?.type).toBe('approval_needed');
      if (approvalEv?.type === 'approval_needed') {
        expect(approvalEv.actionKind).toBe('system_change');
        expect(parseApprovalGrantPayload(approvalEv.payloadPreview).grantedDirs).toContain(worktreesDir);
      }

      // 3. End-to-end SQLite + RunManager + HTTP resolveApproval for non-permission BLOCKED -> human_intervention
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
        id: 'dsh',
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
      const runManager = new RunManager(config, projects, tasks, ops, executors, sse, undefined, undefined, undefined, undefined, settings);
      const { server } = createApiServer({ config, tx, projects, tasks, ops, settings, executors, runManager, sse });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      const auth = { authorization: 'Bearer blk-tok', 'content-type': 'application/json' };
      try {
        const now = new Date().toISOString();
        tasks.insertTask({
          id: 'task-blk-1', projectId: null, title: '改造附件菜单', intent: '改造附件菜单', clarifiedGoal: null,
          workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
          executorId: 'dsh', status: 'running', mergedAt: null, reopenedCount: 0,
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

  it('parses claude_code stream-json and codex exec --json events cleanly', () => {
    // Claude Code stream-json
    expect(parseClaudeCodeJsonLine('not-json')).toBeNull();
    expect(parseClaudeCodeJsonLine('{"type":"system","subtype":"init","session_id":"sess-cc-1"}')).toEqual({
      type: 'session_bound',
      sessionRef: 'sess-cc-1',
    });
    expect(
      parseClaudeCodeJsonLine(
        JSON.stringify({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } },
        }),
      ),
    ).toEqual({ type: 'text_delta', text: 'Hello ' });
    expect(
      parseClaudeCodeJsonLine(
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }] },
        }),
      ),
    ).toEqual({
      type: 'tool_start',
      callId: 'tu_1',
      toolName: 'Bash',
      argsPreview: '{"command":"ls"}',
    });
    expect(
      parseClaudeCodeJsonLine(
        JSON.stringify({
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'README.md', is_error: false }] },
        }),
      ),
    ).toEqual({
      type: 'tool_end',
      callId: 'tu_1',
      ok: true,
      outputPreview: 'README.md',
    });
    expect(parseClaudeCodeJsonLine(JSON.stringify({ type: 'result', subtype: 'success', result: 'All done.' }))).toEqual({
      type: 'completed',
      summary: 'All done.',
    });
    expect(parseClaudeCodeJsonLine(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'boom' }))).toEqual({
      type: 'failed',
      error: 'boom',
    });

    const ccProfile = createClaudeCodeAdapter().getProfile();
    expect(ccProfile.buildArgs({ ...baseReq, resumeSessionRef: 'sess-cc-1' })).toContain('--resume');

    // Codex exec --json
    expect(parseCodexJsonLine('plain log line')).toBeNull();
    expect(parseCodexJsonLine(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }))).toEqual({
      type: 'session_bound',
      sessionRef: 'th-1',
    });
    expect(
      parseCodexJsonLine(
        JSON.stringify({ type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'pnpm test' } }),
      ),
    ).toEqual({
      type: 'tool_start',
      callId: 'cmd-1',
      toolName: 'command_execution',
      argsPreview: 'pnpm test',
    });
    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'cmd-1', type: 'command_execution', exit_code: 0, aggregated_output: 'ok' },
        }),
      ),
    ).toEqual({
      type: 'tool_end',
      callId: 'cmd-1',
      ok: true,
      exitCode: 0,
      outputPreview: 'ok',
    });
    expect(
      parseCodexJsonLine(
        JSON.stringify({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'Finished.' } }),
      ),
    ).toEqual({ type: 'text_delta', text: 'Finished.', committed: true });
    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 30 },
        }),
      ),
    ).toEqual({
      type: 'usage',
      provider: 'codex',
      model: 'codex',
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
    });
    expect(parseCodexJsonLine(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit' } }))).toEqual({
      type: 'failed',
      error: 'rate limit',
    });

    const codexProfile = createCodexAdapter().getProfile();
    expect(codexProfile.buildArgs(baseReq)).toEqual(['exec', '--json', 'list files in repo']);
  });
});
