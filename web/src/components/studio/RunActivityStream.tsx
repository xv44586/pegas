import React, { useMemo, useState } from 'react';
import { ChevronRight, Wrench, BookOpen, Pencil, Terminal, Search, Loader2, Cpu, Sparkles } from 'lucide-react';
import { pegasApi } from '../../api/client.js';
import { MarkdownView } from '../MarkdownView.js';
import {
  auditRowsToActivity,
  formatDurationChinese,
  groupActivityEntries,
  type ActivityEntry,
  type ActivityToolEntry,
  type ToolBatchSegment,
} from './run-activity-grouping.js';
import { ToolDetailCard } from './ToolDetailCards.js';

function CategoryIcon({ category, running }: { category: ActivityToolEntry['category']; running?: boolean }) {
  if (running) return <Loader2 size={13} strokeWidth={1.8} className="animate-spin shrink-0" style={{ color: 'var(--brand)' }} />;
  if (category === 'edit') return <Pencil size={13} strokeWidth={1.6} className="shrink-0" />;
  if (category === 'read') return <BookOpen size={13} strokeWidth={1.6} className="shrink-0" />;
  if (category === 'terminal' || category === 'test' || category === 'git') return <Terminal size={13} strokeWidth={1.6} className="shrink-0" />;
  if (category === 'recall') return <Search size={13} strokeWidth={1.6} className="shrink-0" />;
  return <Wrench size={13} strokeWidth={1.6} className="shrink-0" />;
}

function compactToolLabel(tool: ActivityToolEntry): string {
  if (tool.category === 'terminal' || tool.category === 'test' || tool.category === 'git') {
    return tool.argsPreview || tool.toolName;
  }
  if (/search|web_fetch/i.test(tool.toolName)) {
    return `已搜索网页：${tool.argsPreview || tool.toolName}`;
  }
  return tool.argsPreview ? `${tool.toolName} · ${tool.argsPreview}` : tool.toolName;
}

const ToolBatchRow: React.FC<{ batch: ToolBatchSegment }> = ({ batch }) => {
  const [batchOpen, setBatchOpen] = useState(false);
  const [openTools, setOpenTools] = useState<Record<string, boolean>>({});
  const runningTool = batch.tools.find((t) => t.status === 'running');
  const primaryCategory = batch.tools[0]?.category ?? 'terminal';

  const toggleTool = (id: string) => setOpenTools((prev) => ({ ...prev, [id]: !prev[id] }));

  return (
    <div className="space-y-1">
      {/* Level 1: Compact tool batch line (hover darkens + reveals >) */}
      <button
        type="button"
        onClick={() => setBatchOpen((v) => !v)}
        data-open={String(batchOpen)}
        className="disclosure-row inline-flex items-center gap-2 text-left t-sm py-0.5 max-w-full"
      >
        <CategoryIcon category={primaryCategory} running={batch.hasRunning} />
        <span className="truncate">
          {runningTool ? `正在执行 · ${batch.summary}` : batch.summary}
        </span>
        <span className="disclosure-chevron inline-flex items-center shrink-0">
          <ChevronRight size={14} strokeWidth={1.7} />
        </span>
      </button>

      {/* Level 2: Indented 1px vertical guide line + compact single tool rows */}
      {batchOpen && (
        <div className="ml-1.5 pl-4 border-l space-y-1 pt-0.5" style={{ borderColor: 'var(--border)' }}>
          {batch.tools.map((tool) => {
            const isOpen = !!openTools[tool.id];
            return (
              <div key={tool.id}>
                <button
                  type="button"
                  onClick={() => toggleTool(tool.id)}
                  data-open={String(isOpen)}
                  className="disclosure-row w-full flex items-center gap-2 text-left t-sm py-0.5"
                >
                  <CategoryIcon category={tool.category} running={tool.status === 'running'} />
                  <span className="truncate">{compactToolLabel(tool)}</span>
                  <span className="disclosure-chevron inline-flex items-center shrink-0 ml-1">
                    <ChevronRight size={13} strokeWidth={1.7} />
                  </span>
                </button>
                {/* Level 3: Tool-specific detail card */}
                {isOpen && <ToolDetailCard tool={tool} />}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const LiveActivityStream: React.FC<{ entries: ActivityEntry[] }> = ({ entries }) => {
  const segments = useMemo(() => groupActivityEntries(entries), [entries]);
  if (segments.length === 0) return null;

  return (
    <div className="space-y-2.5">
      {segments.map((seg) => {
        if (seg.kind === 'tool_batch') {
          return <ToolBatchRow key={seg.id} batch={seg} />;
        }
        if (seg.kind === 'dispatch' || seg.kind === 'skill') {
          return (
            <div
              key={seg.id}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full t-xs"
              style={{ background: 'var(--bg-soft)', color: 'var(--ink-2)' }}
            >
              {seg.kind === 'skill'
                ? <Sparkles size={12} strokeWidth={1.7} style={{ color: 'var(--brand)' }} className="shrink-0" />
                : <Cpu size={12} strokeWidth={1.7} style={{ color: 'var(--ink-3)' }} className="shrink-0" />}
              <span className="font-medium">{seg.label}</span>
              {seg.detail && <span style={{ color: 'var(--ink-3)' }}>· {seg.detail}</span>}
            </div>
          );
        }
        if (seg.kind !== 'note') return null;
        return (
          <div key={seg.id} className="t-body leading-relaxed" style={{ color: 'var(--ink)' }}>
            <MarkdownView text={seg.text} />
          </div>
        );
      })}
    </div>
  );
};

interface CompletedActivityDisclosureProps {
  taskId: string | null;
  runId: string | null;
  durationMs?: number | null;
  toolCount?: number | null;
  progressNotes?: string[];
}

export const CompletedActivityDisclosure: React.FC<CompletedActivityDisclosureProps> = ({
  taskId, runId, durationMs, toolCount, progressNotes = [],
}) => {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null);

  const durationLabel = formatDurationChinese(durationMs);
  const hasTools = typeof toolCount === 'number' && toolCount > 0;
  const hasNotes = progressNotes.length > 0;
  if (!durationLabel && !hasTools && !hasNotes) return null;

  const triggerLabel = durationLabel ?? (hasTools ? `共 ${toolCount} 次工具调用` : '查看过程');

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && entries === null && taskId) {
      setLoading(true);
      try {
        const detail = await pegasApi.getTaskDetail(taskId);
        const mapped = auditRowsToActivity(detail.audit ?? [], runId);
        if (mapped.length === 0 && progressNotes.length > 0) {
          setEntries(progressNotes.map((text, idx) => ({ kind: 'note', id: `fallback-note:${idx}`, runId: runId ?? '', text })));
        } else {
          setEntries(mapped);
        }
      } catch {
        setEntries(progressNotes.map((text, idx) => ({ kind: 'note', id: `fallback-note:${idx}`, runId: runId ?? '', text })));
      } finally {
        setLoading(false);
      }
    }
  };

  return (
    <div className="space-y-2.5">
      {/* Level 0: Subtle gray elapsed time; hover darkens + reveals > */}
      <button
        type="button"
        onClick={() => void toggle()}
        data-open={String(open)}
        className="disclosure-row inline-flex items-center gap-1.5 t-sm py-0.5"
      >
        <span>{triggerLabel}</span>
        <span className="disclosure-chevron inline-flex items-center shrink-0">
          <ChevronRight size={14} strokeWidth={1.7} />
        </span>
      </button>

      {/* Level 1..3: Expanded interleaved stream (no heavy outer box) */}
      {open && (
        <div className="pb-1">
          {loading ? (
            <div className="inline-flex items-center gap-2 t-sm" style={{ color: 'var(--ink-3)' }}>
              <Loader2 size={13} strokeWidth={1.8} className="animate-spin" />
              <span>加载执行过程…</span>
            </div>
          ) : entries && entries.length > 0 ? (
            <LiveActivityStream entries={entries} />
          ) : (
            <div className="t-sm" style={{ color: 'var(--ink-3)' }}>本次运行未记录工具调用轨迹。</div>
          )}
        </div>
      )}
    </div>
  );
};
