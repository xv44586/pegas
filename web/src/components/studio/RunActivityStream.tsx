import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Wrench, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';
import { pegasApi } from '../../api/client.js';
import { MarkdownView } from '../MarkdownView.js';
import {
  auditRowsToActivity,
  formatDurationChinese,
  groupActivityEntries,
  type ActivityEntry,
  type ToolBatchSegment,
} from './run-activity-grouping.js';

const ToolBatchRow: React.FC<{ batch: ToolBatchSegment; defaultOpen?: boolean }> = ({ batch, defaultOpen = false }) => {
  const [open, setOpen] = useState(defaultOpen);
  const runningTool = batch.tools.find((t) => t.status === 'running');

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => setOpen((p) => !p)}
        className="w-full flex items-center gap-2 text-left py-1 t-sm hover:opacity-90 tr-fast"
        style={{ color: batch.hasError ? 'var(--err)' : 'var(--ink-3)' }}
      >
        {batch.hasRunning ? (
          <Loader2 size={13} strokeWidth={1.8} className="animate-spin shrink-0" style={{ color: 'var(--brand)' }} />
        ) : (
          <Wrench size={13} strokeWidth={1.6} className="shrink-0" />
        )}
        <span className="truncate">
          {runningTool ? `正在执行 ${runningTool.toolName} · ${batch.summary}` : batch.summary}
        </span>
        <span className="shrink-0 ml-auto inline-flex items-center gap-1 t-num">
          <span>{batch.tools.length}</span>
          {open ? <ChevronDown size={13} strokeWidth={1.6} /> : <ChevronRight size={13} strokeWidth={1.6} />}
        </span>
      </button>

      {open && (
        <div className="ml-4 pl-3 border-l space-y-2" style={{ borderColor: 'var(--border)' }}>
          {batch.tools.map((tool) => (
            <div key={tool.id} className="rounded-[10px] px-3 py-2 space-y-1" style={{ background: 'var(--bg-canvas)' }}>
              <div className="flex items-center gap-2 t-sm">
                {tool.status === 'running' ? (
                  <Loader2 size={12} strokeWidth={1.8} className="animate-spin shrink-0" style={{ color: 'var(--brand)' }} />
                ) : tool.status === 'error' ? (
                  <AlertCircle size={12} strokeWidth={1.8} className="shrink-0" style={{ color: 'var(--err)' }} />
                ) : (
                  <CheckCircle2 size={12} strokeWidth={1.8} className="shrink-0" style={{ color: 'var(--ok)' }} />
                )}
                <span className="t-mono font-medium shrink-0" style={{ color: 'var(--ink)' }}>{tool.toolName}</span>
                {tool.argsPreview && (
                  <span className="t-mono truncate" style={{ color: 'var(--ink-3)' }}>{tool.argsPreview}</span>
                )}
                {tool.resultSummary && (
                  <span className="ml-auto shrink-0 t-sm" style={{ color: 'var(--ink-3)' }}>{tool.resultSummary}</span>
                )}
              </div>
              {tool.outputPreview && (
                <pre className="t-mono t-sm whitespace-pre-wrap break-words max-h-32 overflow-y-auto clean-scroll pt-1" style={{ color: 'var(--ink-2)' }}>
                  {tool.outputPreview}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const LiveActivityStream: React.FC<{ entries: ActivityEntry[] }> = ({ entries }) => {
  const segments = useMemo(() => groupActivityEntries(entries), [entries]);
  if (segments.length === 0) return null;

  return (
    <div className="space-y-2.5 pt-1">
      {segments.map((seg) =>
        seg.kind === 'tool_batch' ? (
          <ToolBatchRow key={seg.id} batch={seg} />
        ) : (
          <div key={seg.id} className="t-body leading-relaxed" style={{ color: 'var(--ink)' }}>
            <MarkdownView text={seg.text} />
          </div>
        ),
      )}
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

  const headerParts = [
    durationLabel,
    hasTools ? `${toolCount} 次工具调用` : null,
    !hasTools && hasNotes ? '过程汇报' : null,
  ].filter(Boolean).join(' · ');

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
    <div className="space-y-2">
      <button
        type="button"
        onClick={() => void toggle()}
        className="inline-flex items-center gap-1.5 t-sm hover:opacity-90 tr-fast"
        style={{ color: 'var(--ink-3)' }}
      >
        <span>{headerParts}</span>
        {open ? <ChevronDown size={14} strokeWidth={1.6} /> : <ChevronRight size={14} strokeWidth={1.6} />}
      </button>

      {open && (
        <div className="rounded-[12px] border px-3.5 py-2.5 space-y-2" style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)' }}>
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
