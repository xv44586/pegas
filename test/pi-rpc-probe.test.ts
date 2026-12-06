import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { summarizeProbeUsage } from '../scripts/probe-pi-rpc.js';
import type { ExecutionRequest } from '../server/src/executor/adapter.js';
import { createPiRpcAdapter } from '../server/src/executor/adapters/pi-rpc-adapter.js';
import { resolvePiOpenAiChatBaseUrl } from '../server/src/executor/adapters/pi-model.js';
import { readRpcLines } from '../server/src/executor/adapters/pi-rpc-lines.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { selectRunExecutor } from '../server/src/executor/run-manager-helpers.js';

async function collectLines(chunks: Buffer[]): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of readRpcLines(Readable.from(chunks))) lines.push(line);
  return lines;
}

describe('Pi RPC LF framing', () => {
  it('preserves Unicode separators and large payloads when UTF-8 spans chunks', async () => {
    const first = JSON.stringify({ text: '左\u2028中\u2029右' });
    const second = JSON.stringify({ text: 'a'.repeat(64_000) });
    const stream = Buffer.from(first + '\n' + second + '\n');
    const separator = stream.indexOf(Buffer.from('\u2028'));
    const lines = await collectLines([stream.subarray(0, separator + 1), stream.subarray(separator + 1)]);
    expect(lines).toEqual([first, second]);
  });

  it('rejects a truncated final record', async () => {
    await expect(collectLines([Buffer.from('{"text":"partial')])).rejects.toThrow('incomplete RPC record');
  });
});

describe('Pi model probe', () => {
  it('counts fully cached input as model usage', () => {
    expect(summarizeProbeUsage({ input: 0, cacheRead: 21, output: 4 })).toEqual({
      inputTokens: 21,
      uncachedInputTokens: 0,
      cacheReadTokens: 21,
      cacheWriteTokens: 0,
      outputTokens: 4,
    });
    expect(() => summarizeProbeUsage({ input: 0, output: 4 })).toThrow('did not report input usage');
  });

  it('uses the same gateway root for Pi and the Pegas model client', () => {
    for (const input of ['http://127.0.0.1:4312', 'http://127.0.0.1:4312/v1', 'http://127.0.0.1:4312/v1/chat/completions']) {
      expect(resolvePiOpenAiChatBaseUrl(input, 'fixture')).toBe('http://127.0.0.1:4312/v1');
    }
    expect(resolvePiOpenAiChatBaseUrl('http://127.0.0.1:4312/custom/chat/completions', 'fixture')).toBe('http://127.0.0.1:4312/custom');
  });
});

describe('Pi workspace tool projection', () => {
  it('does not substitute the retired builtin fallback for an unavailable executor', async () => {
    const registry = new ExecutorRegistry();
    const startRun = vi.fn();
    registry.register({ id: 'builtin', startRun, healthCheck: async () => ({ ok: true }) });
    registry.register({ id: 'pi', startRun, healthCheck: async () => ({ ok: false, detail: 'Pi fixture unavailable' }) });
    expect(await selectRunExecutor(registry, 'pi', false)).toBe(registry.get('pi'));
    await expect(selectRunExecutor(registry, 'pi', true)).rejects.toThrow('Pi fixture unavailable');
  });

  it.skipIf(process.platform === 'win32').each([true, false])('requires readiness and projects only delivery text (LESSON-09), ready=%s', async (ready) => {
    const dir = mkdtempSync(join(tmpdir(), 'pegas-tool-projection-'));
    const cli = join(dir, 'pi-fixture.cjs');
    const promptFlag = join(dir, 'was-prompted');
    const fixture = `#!${process.execPath}
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const readline = require('node:readline');
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'get_state') {
    if (${ready}) writeFileSync(join(arg('--agent-dir'), 'pegas-workspace-ready.json'), '["list_dir","read_file","run_command","search_text"]');
    send({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: {
      sessionId: 'tool-run-fixture', sessionFile: join(arg('--session-dir'), 'test_tool-run-fixture.jsonl'),
    } });
  }
  if (cmd.type === 'prompt') {
    writeFileSync(${JSON.stringify(promptFlag)}, cmd.message);
    send({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
    send({ type: 'tool_execution_start', toolCallId: 'one', toolName: 'read_file', args: { rawFixture: 'raw fixture text' } });
    send({ type: 'tool_execution_end', toolCallId: 'one', toolName: 'read_file', result: { content: [{ text: 'raw fixture text' }] } });
    send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [
      { type: 'thinking', thinking: 'internal fixture thought', text: 'internal fixture thought' },
      { type: 'toolCall', name: 'read_file', arguments: { path: 'raw assistant tool argument' }, text: 'raw assistant tool argument' },
      { type: 'text', text: 'Fixture complete. {"rowCount":3}' },
    ] } });
    send({ type: 'agent_settled', aborted: false });
  }
});
`;
    writeFileSync(cli, fixture, { mode: 0o700 });
    try {
      const adapter = createPiRpcAdapter(cli);
      const handle = await adapter.startRun({
        runId: 'run-one', taskId: 'task-one', workingDirectory: dir, executorStateDir: dir, approvalPolicy: 'read_only',
        llmBinding: { protocol: 'openai-chat', providerName: 'fixture', baseUrl: 'http://127.0.0.1:4312', apiKey: '', model: 'fixture' },
        context: { sections: { systemPrompt: '', manualAndPinned: '', toolsAndMcp: '', taskAndHistory: 'Fixture task.\n\nPrevious Progress Checkpoint: checked.\nPast Messages: already sent.' } } as ExecutionRequest['context'],
        capabilityFilePath: join(dir, 'unused.candidate.cap'), allocatedPorts: { api: 0, web: 0 }, resumeSessionRef: null,
        allowedConnectionIds: [], managedToolsPath: dir, budgetLimits: { maxUsd: 1, maxToolSteps: 1 },
        workspaceToolReceipt: (id) => id === 'one' ? { toolName: 'read_file', argsPreview: 'fixture.txt', ok: true, outputPreview: 'Read fixture.txt.' } : undefined,
      });
      const events = [];
      expect(handle.requiresStopConfirmation).toBe(true);
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === 'completed') {
          const kill = vi.spyOn(process, 'kill');
          try {
            await handle.cancel();
            expect(kill.mock.calls.filter(([pid]) => pid === -handle.pgid)).toEqual([]);
          } finally { kill.mockRestore(); }
        }
      }
      expect(existsSync(promptFlag)).toBe(ready);
      if (ready) {
        const prompt = readFileSync(promptFlag, 'utf8');
        expect(prompt).toContain('Registered Pegas tools: list_dir, read_file, search_text, run_command.');
        expect(prompt).toContain('Previous Progress Checkpoint: checked.');
        expect(prompt).toContain('Past Messages: already sent.');
        expect(events.map((event) => event.type)).toEqual(['session_bound', 'tool_start', 'tool_end', 'completed']);
        expect(events[2]).toMatchObject({ ok: true, outputPreview: 'Read fixture.txt.' });
        expect(events[3]).toMatchObject({ summary: 'Fixture complete. {"rowCount":3}' });
        const projected = JSON.stringify(events);
        for (const privateText of ['raw fixture text', 'internal fixture thought', 'raw assistant tool argument']) {
          expect(projected).not.toContain(privateText);
        }
      } else {
        expect(events.map((event) => event.type)).toEqual(['failed']);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
