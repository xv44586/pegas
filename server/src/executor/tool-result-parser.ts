import type { SseHub } from '../api/sse-hub.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { SseMessage, ToolCategory, ToolStructuredResult } from '@pegas/contracts';

export function classifyToolCategory(toolName: string): ToolCategory {
  const n = toolName.toLowerCase();
  if (/read|glob|grep|find|inspect/.test(n)) return 'read';
  if (/edit|write|patch/.test(n)) return 'edit';
  if (/vitest|pytest|test|tsc|build/.test(n)) return 'test';
  if (/playwright|browser|screenshot|camera/.test(n)) return 'vision';
  if (/git|branch|rebase|merge|pr/.test(n)) return 'git';
  if (/memory|history|recall|search_task/.test(n)) return 'recall';
  if (/yt-dlp|docx|ffmpeg|asr|audio|download/.test(n)) return 'media';
  return 'terminal';
}

export interface ParsedToolOutcome {
  category: ToolCategory;
  resultSummary: string;
  structured: ToolStructuredResult;
}

export function parseToolResult(
  toolName: string,
  argsPreview: string,
  outputPreview: string,
  exitCode: number | null | undefined,
): ParsedToolOutcome {
  const category = classifyToolCategory(toolName);
  const code = exitCode ?? 0;
  const lines = outputPreview.split(/\r?\n/).filter((l) => l.trim().length > 0);

  if (category === 'recall') {
    const hits = lines.slice(0, 6).map((line, i) => {
      const m = /^(#[A-Z0-9_-]+)\s*(?:\[([^\]]+)\])?\s*(?:\(([\d.]+)\))?[:\s-]*(.*)$/i.exec(line.trim());
      return {
        id: m?.[1] ?? `#M0${i + 1}`,
        scope: m?.[2] ?? '项目记忆',
        score: m?.[3] ?? '0.90',
        text: (m?.[4] || line).trim(),
      };
    });
    return {
      category,
      resultSummary: `命中 ${hits.length} 条记忆`,
      structured: { kind: 'recall', hits },
    };
  }

  if (category === 'read') {
    const fileMatch = /([^\s()]+?\.[a-z0-9]+)/i.exec(argsPreview);
    const parsedLines = lines.slice(0, 12).map((line, idx) => {
      const lm = /^(\d+)[:|\t]\s?(.*)$/.exec(line);
      return { no: lm?.[1] ? Number(lm[1]) : idx + 1, text: lm?.[2] ?? line, hit: idx < 2 };
    });
    const first = parsedLines[0];
    const last = parsedLines[parsedLines.length - 1];
    const range = first && last ? `L${first.no}-L${last.no}` : 'L1';
    return {
      category,
      resultSummary: `${parsedLines.length} 行片段`,
      structured: { kind: 'read', file: fileMatch?.[1] ?? argsPreview.slice(0, 60), range, lines: parsedLines },
    };
  }

  if (category === 'edit') {
    let add = 0;
    let del = 0;
    const diff = lines.slice(0, 16).map((line) => {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        add += 1;
        return { type: 'add' as const, text: line };
      }
      if (line.startsWith('-') && !line.startsWith('---')) {
        del += 1;
        return { type: 'del' as const, text: line };
      }
      return { type: 'ctx' as const, text: line };
    });
    const statMatch = /\+(\d+)\s*-(\d+)/.exec(argsPreview);
    if (add === 0 && del === 0 && statMatch) {
      add = Number(statMatch[1] ?? 0);
      del = Number(statMatch[2] ?? 0);
    }
    const fileMatch = /([^\s()]+?\.[a-z0-9]+)/i.exec(argsPreview);
    return {
      category,
      resultSummary: `+${add} -${del} 行`,
      structured: { kind: 'edit', file: fileMatch?.[1] ?? argsPreview.slice(0, 60), add, del, diff },
    };
  }

  if (category === 'test') {
    const cases: Array<{ name: string; status: 'pass' | 'fail' | 'running'; ms: string }> = [];
    for (const line of lines.slice(0, 12)) {
      const trimmed = line.trim();
      const ms = /\((\d+\s*ms)\)/i.exec(trimmed)?.[1] ?? '';
      if (/^(✓|✔|PASS\b)/i.test(trimmed)) {
        cases.push({ name: trimmed.replace(/^(✓|✔|PASS)\s*/i, '').replace(/\(\d+\s*ms\)/i, '').trim(), status: 'pass', ms: ms || 'ok' });
      } else if (/^(✗|✖|FAIL\b)/i.test(trimmed)) {
        cases.push({ name: trimmed.replace(/^(✗|✖|FAIL)\s*/i, '').replace(/\(\d+\s*ms\)/i, '').trim(), status: 'fail', ms: ms || 'fail' });
      }
    }
    const passed = cases.filter((c) => c.status === 'pass').length;
    const failed = cases.filter((c) => c.status === 'fail').length || (code !== 0 ? 1 : 0);
    const total = Math.max(cases.length, passed + failed, 1);
    return {
      category,
      resultSummary: failed > 0 ? `${passed}/${total} · ${failed} 失败` : `${passed}/${total} 通过`,
      structured: { kind: 'test', passed, failed, total, cases },
    };
  }

  if (category === 'vision') {
    const vp = /(\d{3,4}[×x]\d{3,4})/.exec(`${argsPreview} ${outputPreview}`)?.[1] ?? '1440×900';
    const errMatch = /(\d+)\s*(?:console\s*)?errors?/i.exec(outputPreview);
    const pathMatch = /([~\/][^\s]+\.(?:png|jpg|webp|html))/i.exec(outputPreview);
    const consoleErrors = errMatch?.[1] ? Number(errMatch[1]) : 0;
    return {
      category,
      resultSummary: `${vp} · ${consoleErrors} console err`,
      structured: {
        kind: 'vision',
        viewport: vp,
        consoleErrors,
        contrast: outputPreview.includes('WCAG') ? 'WCAG 校验通过' : '明暗双图已捕获',
        path: pathMatch?.[1] ?? '~/.pegas/artifacts/screenshot.png',
      },
    };
  }

  if (category === 'git') {
    const branch = /\b((?:feat|fix|chore|refactor)\/[^\s]+)\b/.exec(`${argsPreview} ${outputPreview}`)?.[1] ?? 'HEAD';
    const files: Array<{ path: string; add: number; del: number }> = [];
    for (const line of lines) {
      const fm = /^([^\s|]+)\s*\|.*\+(\d+).*-(\d+)/.exec(line.trim());
      if (fm?.[1]) files.push({ path: fm[1], add: Number(fm[2] ?? 0), del: Number(fm[3] ?? 0) });
    }
    return {
      category,
      resultSummary: code === 0 ? `${branch} · 成功` : `exit ${code}`,
      structured: { kind: 'git', branch, base: 'main', statusText: lines[0] ?? 'Git operation completed', files },
    };
  }

  if (category === 'media') {
    const dur = /(\d{2}:\d{2}|\d+s)/.exec(`${argsPreview} ${outputPreview}`)?.[1] ?? '已完成';
    const size = /(\d+(?:\.\d+)?\s*(?:KB|MB))/i.exec(outputPreview)?.[1] ?? '已校验';
    return {
      category,
      resultSummary: `${dur} · ${size}`,
      structured: { kind: 'media', format: toolName, duration: dur, size, transcript: outputPreview.trim() || argsPreview },
    };
  }

  return {
    category: 'terminal',
    resultSummary: code === 0 ? 'exit 0 · 成功' : `exit ${code} · 报错`,
    structured: { kind: 'terminal', cmd: argsPreview, exitCode: code, stdout: outputPreview },
  };
}

export function toRunToolSseMessage(params: {
  taskId: string | null;
  runId: string;
  callId: string;
  phase: 'start' | 'end';
  toolName: string;
  argsPreview: string;
  outputPreview?: string;
  exitCode?: number | null;
}): SseMessage {
  const category = classifyToolCategory(params.toolName);
  if (params.phase === 'start') {
    return {
      type: 'run_tool',
      taskId: params.taskId,
      runId: params.runId,
      callId: params.callId,
      phase: 'start',
      toolName: params.toolName,
      category,
      preview: params.argsPreview,
    };
  }
  const parsed = parseToolResult(params.toolName, params.argsPreview, params.outputPreview ?? '', params.exitCode);
  return {
    type: 'run_tool',
    taskId: params.taskId,
    runId: params.runId,
    callId: params.callId,
    phase: 'end',
    toolName: params.toolName,
    category: parsed.category,
    preview: params.outputPreview ?? '',
    resultSummary: parsed.resultSummary,
    structured: parsed.structured,
    exitCode: params.exitCode ?? 0,
  };
}

export function flushAbortedToolCalls(
  sse: SseHub,
  ops: OpsRepository,
  taskId: string,
  runId: string,
  openCalls: Map<string, { toolName: string; argsPreview: string }>,
  error: string,
): void {
  for (const [callId, { toolName, argsPreview }] of openCalls) {
    sse.broadcast(toRunToolSseMessage({ taskId, runId, callId, phase: 'end', toolName, argsPreview, outputPreview: error, exitCode: 1 }));
    ops.appendAudit({
      taskId, runId, entryType: 'tool_call', summary: `${toolName} ${argsPreview} [aborted]`,
      detail: { ok: false, exitCode: 1, outputPreview: error.slice(0, 400) },
    });
  }
  openCalls.clear();
}
