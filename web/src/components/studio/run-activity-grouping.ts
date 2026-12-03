import type { ToolCategory } from '@pegas/contracts';

export interface ActivityToolEntry {
  kind: 'tool';
  id: string;
  runId: string;
  toolName: string;
  category: ToolCategory;
  argsPreview: string;
  outputPreview?: string;
  resultSummary?: string;
  status: 'running' | 'done' | 'error';
  exitCode?: number | null;
}

export interface ActivityNoteEntry {
  kind: 'note';
  id: string;
  runId: string;
  text: string;
  createdAt?: string;
}

export interface ActivityDispatchEntry {
  kind: 'dispatch' | 'skill';
  id: string;
  runId: string;
  label: string;
  detail?: string;
  createdAt?: string;
}

export type ActivityEntry = ActivityToolEntry | ActivityNoteEntry | ActivityDispatchEntry;

export interface ToolBatchSegment {
  kind: 'tool_batch';
  id: string;
  tools: ActivityToolEntry[];
  summary: string;
  hasRunning: boolean;
  hasError: boolean;
}

export interface NoteSegment {
  kind: 'note';
  id: string;
  text: string;
}

export interface DispatchSegment {
  kind: 'dispatch' | 'skill';
  id: string;
  label: string;
  detail?: string;
}

export type ActivitySegment = ToolBatchSegment | NoteSegment | DispatchSegment;

export interface RawAuditRow {
  id: number;
  runId: string;
  entryType: string;
  summary: string;
  detailJson?: string;
  createdAt: string;
}

const CATEGORY_VERB: Record<ToolCategory, string> = {
  read: '读取了文件',
  edit: '编辑了文件',
  terminal: '运行了命令',
  test: '运行了测试',
  vision: '检查了界面',
  git: '执行了 Git 操作',
  recall: '检索了记忆',
  media: '处理了媒体',
};

export function inferToolCategory(toolName: string): ToolCategory {
  const n = toolName.toLowerCase();
  if (/edit|write|patch|replace/.test(n)) return 'edit';
  if (/test|vitest|jest|pytest|tsc/.test(n)) return 'test';
  if (/git/.test(n)) return 'git';
  if (/memory|recall|session_search/.test(n)) return 'recall';
  if (/playwright|screenshot|vision|browser/.test(n)) return 'vision';
  if (/asr|whisper|ffmpeg|audio|video|pdf|docx/.test(n)) return 'media';
  if (/read|list|glob|grep|find|search|web_fetch|fetch/.test(n)) return 'read';
  return 'terminal';
}

export function summarizeToolBatch(tools: ActivityToolEntry[]): string {
  const counts = new Map<ToolCategory, number>();
  const order: ToolCategory[] = [];
  for (const t of tools) {
    if (!counts.has(t.category)) order.push(t.category);
    counts.set(t.category, (counts.get(t.category) ?? 0) + 1);
  }
  return order
    .map((cat) => {
      const n = counts.get(cat) ?? 1;
      const base = CATEGORY_VERB[cat];
      return n > 1 ? `${base}(${n})` : base;
    })
    .join(' · ');
}

export function groupActivityEntries(entries: ActivityEntry[]): ActivitySegment[] {
  const segments: ActivitySegment[] = [];
  let currentTools: ActivityToolEntry[] = [];

  const flushTools = () => {
    if (currentTools.length === 0) return;
    segments.push({
      kind: 'tool_batch',
      id: `batch:${currentTools[0]!.id}`,
      tools: currentTools,
      summary: summarizeToolBatch(currentTools),
      hasRunning: currentTools.some((t) => t.status === 'running'),
      hasError: currentTools.some((t) => t.status === 'error'),
    });
    currentTools = [];
  };

  for (const entry of entries) {
    if (entry.kind === 'tool') {
      currentTools.push(entry);
    } else if (entry.kind === 'dispatch' || entry.kind === 'skill') {
      if (entry.label.trim()) {
        flushTools();
        segments.push({
          kind: entry.kind,
          id: entry.id,
          label: entry.label.trim(),
          detail: entry.detail,
        });
      }
    } else if (entry.kind === 'note' && entry.text.trim()) {
      flushTools();
      segments.push({ kind: 'note', id: entry.id, text: entry.text.trim() });
    }
  }
  flushTools();
  return segments;
}

const AUDIT_INCLUDED_TYPES = new Set([
  'tool_call',
  'progress_note',
  'dispatch',
  'executor_dispatch',
  'skill_loaded',
  'profile_selected',
]);

export function auditRowsToActivity(rows: RawAuditRow[], runId?: string | null): ActivityEntry[] {
  const filtered = rows
    .filter((r) => (!runId || r.runId === runId) && AUDIT_INCLUDED_TYPES.has(r.entryType))
    .sort((a, b) => a.id - b.id);

  const entries: ActivityEntry[] = [];
  for (const row of filtered) {
    let detail: Record<string, unknown> = {};
    try {
      detail = JSON.parse(row.detailJson || '{}') as Record<string, unknown>;
    } catch {
      detail = {};
    }
    if (row.entryType === 'progress_note') {
      const text = typeof detail.text === 'string' && detail.text.trim() ? detail.text : row.summary;
      if (text.trim()) {
        entries.push({ kind: 'note', id: `audit-note:${row.id}`, runId: row.runId, text, createdAt: row.createdAt });
      }
      continue;
    }
    if (
      row.entryType === 'dispatch'
      || row.entryType === 'executor_dispatch'
      || row.entryType === 'skill_loaded'
      || row.entryType === 'profile_selected'
    ) {
      const label = typeof detail.label === 'string' && detail.label.trim() ? detail.label : row.summary;
      if (label.trim()) {
        entries.push({
          kind: row.entryType === 'skill_loaded' ? 'skill' : 'dispatch',
          id: `audit-dispatch:${row.id}`,
          runId: row.runId,
          label,
          detail: typeof detail.reason === 'string' ? detail.reason : undefined,
          createdAt: row.createdAt,
        });
      }
      continue;
    }
    const [toolName = 'tool', ...rest] = row.summary.split(' ');
    const ok = detail.ok !== false;
    entries.push({
      kind: 'tool',
      id: `audit-tool:${row.id}`,
      runId: row.runId,
      toolName,
      category: inferToolCategory(toolName),
      argsPreview: rest.join(' ').trim(),
      outputPreview: typeof detail.outputPreview === 'string' ? detail.outputPreview : undefined,
      status: ok ? 'done' : 'error',
      exitCode: typeof detail.exitCode === 'number' ? detail.exitCode : null,
    });
  }
  return entries;
}

export function formatDurationChinese(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `用时 ${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `用时 ${mins} 分 ${secs} 秒` : `用时 ${mins} 分钟`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `用时 ${hrs} 小时 ${remMins} 分` : `用时 ${hrs} 小时`;
}
