import { describe, expect, it } from 'vitest';
import { ArtifactKindSchema, SseMessageSchema, ToolCategorySchema } from '../packages/contracts/src/index.js';
import { computeCausalLineage } from '../web/src/components/studio/causal-map-types.js';
import { formatElapsed, healthMeta, taskStatusLabel } from '../web/src/components/studio/DotMatrixLoader.js';
import { classifyTool } from '../web/src/components/tool-trace/tool-meta.js';

describe('UI Tool Categories, Structured Tool Results & 11 ArtifactKind Contracts', () => {
  it('classifies all 8 tool categories deterministically', () => {
    expect(classifyTool('read_file').cat).toBe('read');
    expect(classifyTool('grep').cat).toBe('read');
    expect(classifyTool('edit_file').cat).toBe('edit');
    expect(classifyTool('vitest').cat).toBe('test');
    expect(classifyTool('playwright').cat).toBe('vision');
    expect(classifyTool('git_worktree').cat).toBe('git');
    expect(classifyTool('search_memory').cat).toBe('recall');
    expect(classifyTool('asr_transcribe').cat).toBe('media');
    expect(classifyTool('bash').cat).toBe('terminal');
    expect(ToolCategorySchema.options).toHaveLength(8);
  });

  it('validates SSE run_tool messages with structured results for all 8 categories', () => {
    const samples = [
      { kind: 'recall' as const, hits: [{ id: '#M04', scope: '项目记忆', score: '0.96', text: '15s heartbeat' }] },
      { kind: 'read' as const, file: 'src/ws/device-gateway.ts', range: 'L1-L20', lines: [{ no: 1, text: 'export {}', hit: true }] },
      { kind: 'edit' as const, file: 'src/ws/types.ts', add: 3, del: 0, diff: [{ type: 'add' as const, text: '+ lastPongAt: number;' }] },
      { kind: 'test' as const, passed: 4, failed: 0, total: 4, cases: [{ name: 'heartbeat', status: 'pass' as const, ms: '12ms' }] },
      { kind: 'vision' as const, viewport: '1440x900', consoleErrors: 0, contrast: '8.9:1', path: '/tmp/shot.png' },
      { kind: 'git' as const, branch: 'feat/ws', base: 'main', statusText: '0 conflicts', files: [{ path: 'a.ts', add: 10, del: 2 }] },
      { kind: 'media' as const, format: 'OGG Opus', duration: '00:24', size: '92 KB', transcript: '测试语音' },
      { kind: 'terminal' as const, cmd: 'pnpm typecheck', exitCode: 0, stdout: '0 errors' },
    ];
    for (const structured of samples) {
      const parsed = SseMessageSchema.parse({
        type: 'run_tool',
        taskId: 'task-101',
        runId: 'run-1',
        callId: `call-${structured.kind}`,
        phase: 'end',
        toolName: structured.kind,
        category: structured.kind,
        preview: 'preview',
        resultSummary: 'ok',
        structured,
        exitCode: 0,
      });
      expect(parsed.type).toBe('run_tool');
    }
  });

  it('validates all 11 ArtifactKind variants', () => {
    expect(ArtifactKindSchema.options).toEqual([
      'screenshot',
      'diff',
      'test_output',
      'file',
      'report',
      'audio',
      'image',
      'diagram',
      'video',
      'doc_diff',
      'project',
    ]);
  });

  it('computes bidirectional causal map lineage and formats Watchdog liveness metadata (UI-08)', () => {
    const edges = [
      { from: 'in-intent', to: 'ex-run1', active: false },
      { from: 'ex-run1', to: 'ex-gate', active: true },
      { from: 'ex-gate', to: 'ex-cur', active: true },
      { from: 'ex-cur', to: 'out-diff', active: true },
      { from: 'other-src', to: 'other-dst', active: false },
    ];
    const lineage = computeCausalLineage('ex-gate', edges);
    expect([...lineage.litNodes].sort()).toEqual(['ex-cur', 'ex-gate', 'ex-run1', 'in-intent', 'out-diff']);
    expect([...lineage.litEdges].sort()).toEqual([0, 1, 2, 3]);
    expect(lineage.litNodes.has('other-src')).toBe(false);

    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(192)).toBe('03:12');
    expect(healthMeta('stalled').label).toBe('疑似卡死');
    expect(healthMeta('quiet').label).toBe('静默运行');
    expect(healthMeta('healthy').label).toBe('巡检正常');
    expect(taskStatusLabel('waiting_approval')).toBe('待授权');
  });
});
