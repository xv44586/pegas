import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildEnrichedPath } from '../server/src/executor/adapters/cli-subprocess-adapter.js';
import { buildDshLlmPatchYaml, createDshAdapter, detectDshSandboxBlock, parseDshJsonLine, postProcessDshEvent } from '../server/src/executor/adapters/dsh-adapter.js';
import { buildPiModelsJson, createPiAdapter, parsePiJsonLine } from '../server/src/executor/adapters/pi-adapter.js';
import { parseApprovalGrantPayload, resolveExecutorStateDir } from '../server/src/executor/run-manager-helpers.js';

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
      }
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });
});
