import { describe, expect, it } from 'vitest';
import { SseMessageSchema } from '../packages/contracts/src/index.js';
import { parseToolResult, toRunToolSseMessage } from '../server/src/executor/tool-result-parser.js';

describe('Executor Tool Result Parser (8 Structured Categories)', () => {
  it('parses recall, read, edit, and test outputs into structured payloads', () => {
    const recall = parseToolResult('search_memory', 'query="heartbeat"', '#M04 [项目记忆] (0.96): WebSocket 心跳超时 15s', 0);
    expect(recall.category).toBe('recall');
    expect(recall.structured.kind).toBe('recall');
    if (recall.structured.kind === 'recall') expect(recall.structured.hits[0]?.id).toBe('#M04');

    const read = parseToolResult('read_file', 'src/ws/device-gateway.ts', '42: export const activeDevices = new Map();\n43: export function ping() {}', 0);
    expect(read.structured.kind).toBe('read');
    if (read.structured.kind === 'read') expect(read.structured.range).toBe('L42-L43');

    const edit = parseToolResult('edit_file', 'src/ws/types.ts', '- old\n+ lastPongAt: number;\n+ heartbeatTimer?: NodeJS.Timeout;', 0);
    expect(edit.resultSummary).toBe('+2 -1 行');
    expect(edit.structured.kind).toBe('edit');

    const test = parseToolResult('vitest', 'test/hb.test.ts', '✓ marks online (12ms)\n✗ handles race (24ms)', 1);
    expect(test.structured.kind).toBe('test');
    if (test.structured.kind === 'test') {
      expect(test.structured.passed).toBe(1);
      expect(test.structured.failed).toBe(1);
    }
  });

  it('parses vision, git, media, and terminal outputs and produces valid SSE messages', () => {
    const vision = parseToolResult('playwright', 'screenshot /settings 1440x900', 'Saved ~/.pegas/artifacts/shot.png with 0 console errors WCAG', 0);
    expect(vision.structured.kind).toBe('vision');

    const git = parseToolResult('git_rebase', 'git rebase main feat/ws-hb', 'src/a.ts | +12 -3', 0);
    expect(git.structured.kind).toBe('git');

    const media = parseToolResult('asr_transcribe', 'voice.ogg', '00:24 92 KB 语音转写内容', 0);
    expect(media.structured.kind).toBe('media');

    const sse = toRunToolSseMessage({
      taskId: 'task-101',
      runId: 'run-1',
      callId: 'c-1',
      phase: 'end',
      toolName: 'bash',
      argsPreview: 'pnpm typecheck',
      outputPreview: 'error TS2339',
      exitCode: 1,
    });
    expect(SseMessageSchema.parse(sse).type).toBe('run_tool');
  });
});
