import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { assertSafeProviderUrl, resolveProviderEndpoint, UniversalLlmClient } from '../server/src/domain/llm-client.js';
import { buildPiModelsJson } from '../server/src/executor/adapters/pi-adapter.js';
import { resolveStandardProviderSpec } from '../server/src/executor/llm-binding.js';
import type { ExecutorLlmBinding } from '../server/src/executor/adapter.js';

interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export function summarizeProbeUsage(usage: PiUsage) {
  const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = usage;
  const inputTokens = input + cacheRead + cacheWrite;
  assert(inputTokens > 0, 'The configured model did not report input usage');
  assert(output > 0, 'The configured model did not report output usage');
  return { inputTokens, uncachedInputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output };
}

export function resolveProbeBaseUrl(baseUrl: string, model: string): string {
  const url = assertSafeProviderUrl(baseUrl);
  assert(!url.search && !url.hash, 'Use a probe base URL without a query or fragment');
  return resolveProviderEndpoint('openai-chat', url.href, model).replace(/\/chat\/completions$/i, '');
}

export async function* readRpcLines(stdout: Readable): AsyncGenerator<string> {
  let pending = '';
  stdout.setEncoding('utf8');
  for await (const chunk of stdout) {
    pending += chunk;
    let end = pending.indexOf('\n');
    while (end >= 0) {
      yield pending.slice(0, end);
      pending = pending.slice(end + 1);
      end = pending.indexOf('\n');
    }
  }
  assert.equal(pending, '', 'Pi ended with an incomplete RPC record');
}

async function probeLiveModel(binding: ExecutorLlmBinding): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'pegas-pi-rpc-'));
  try {
    const agentDir = join(home, 'agent');
    await mkdir(agentDir);
    await writeFile(join(agentDir, 'models.json'), JSON.stringify(buildPiModelsJson(binding)), { mode: 0o600 });
    const spec = resolveStandardProviderSpec(binding);
    const child = spawn(process.env.PEGAS_PI_PROBE_BIN || 'pi', [
      '--mode', 'rpc', '--provider', spec.providerKey, '--model', binding.model, '--thinking', 'off',
      '--agent-dir', agentDir, '--session-dir', join(home, 'sessions'), '--no-session',
      '--no-tools', '--no-mcp', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files',
    ], {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, [spec.apiKeyEnv]: binding.apiKey },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let processFailed = false;
    child.once('error', () => { processFailed = true; });
    child.stdin.on('error', () => { processFailed = true; });
    const close = new Promise<number | null>((resolve) => child.once('close', resolve));
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
    try {
      child.stdin.write(JSON.stringify({
        id: 'probe',
        type: 'prompt',
        message: 'This is a connection check. Reply with exactly: PEGAS_RPC_OK',
      }) + '\n');
      let accepted = false;
      let settled = false;
      let assistantText = '';
      let usage: PiUsage = {};
      for await (const line of readRpcLines(child.stdout)) {
        const event = JSON.parse(line);
        if (event.type === 'response' && event.id === 'probe') {
          assert.equal(event.success, true, 'Pi rejected the prompt');
          assert.equal(event.data?.disposition, 'started', 'Pi did not start a model request');
          accepted = true;
        }
        if (event.type === 'message_end' && event.message?.role === 'assistant') {
          assert.equal(event.message.stopReason, 'stop', 'The configured model did not finish normally');
          usage = event.message.usage ?? {};
          for (const part of event.message.content ?? []) {
            if (part.type === 'text' && typeof part.text === 'string') assistantText += part.text;
          }
        }
        if (event.type === 'agent_settled') {
          settled = true;
          child.stdin.end();
        }
      }
      assert(accepted && settled, 'Pi ended before acknowledging and settling the request');
      assert(assistantText.includes('PEGAS_RPC_OK'), 'The configured model did not return the expected marker');
      const counters = summarizeProbeUsage(usage);
      const code = await close;
      assert(!processFailed && code === 0, 'Pi exited abnormally');
      console.log(JSON.stringify({
        protocol: binding.protocol,
        model: binding.model,
        accepted,
        settled,
        ...counters,
      }));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await close;
      clearTimeout(timeout);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function runLiveProbeFromEnv(): Promise<void> {
  const configuredUrl = process.env.PEGAS_PI_PROBE_BASE_URL?.trim();
  const model = process.env.PEGAS_PI_PROBE_MODEL?.trim();
  const apiKey = process.env.PEGAS_PI_PROBE_API_KEY;
  assert(configuredUrl && model && apiKey, 'Set the probe base URL, model, and API key in the environment');
  const protocol = 'openai-chat';
  const provider = 'Pegas RPC probe';
  const baseUrl = resolveProbeBaseUrl(configuredUrl, model);
  const client = new UniversalLlmClient({ protocol, provider, baseUrl: configuredUrl, model, apiKey });
  await probeLiveModel({ protocol, providerName: provider, baseUrl, model, apiKey });
  const result = await client.completeText([{ role: 'user', content: 'This is a connection check. Reply with exactly: PEGAS_GATEWAY_OK' }]);
  assert(result.content.includes('PEGAS_GATEWAY_OK'), 'The Pegas model client did not return the expected marker');
  console.log(JSON.stringify({ modelClient: 'Pegas', protocol, model, verified: true }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runLiveProbeFromEnv().catch((error: unknown) => {
    console.error(error instanceof assert.AssertionError ? error.message : 'Pi live probe failed before verification');
    process.exitCode = 1;
  });
}
