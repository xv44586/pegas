import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Check, AlertTriangle } from 'lucide-react';

export interface RouterTraceData {
  stage: number | string;
  systemPrompt: string;
  userPrompt: string;
  rawResponse: string;
  decision?: { action?: string; confidence?: number; taskId?: string; subAction?: string; projectId?: string | null };
  finalAction?: string;
  overriddenBy?: string;
  parseError?: string;
  model?: string;
  latencyMs?: number;
}

type TraceSectionId = 'system' | 'user' | 'raw';

const PREVIEW_LINES = 10;
const STEP_LINES = 30;

const ProgressivePre: React.FC<{ text: string }> = ({ text }) => {
  const lines = text.split('\n');
  const [visibleLines, setVisibleLines] = useState(PREVIEW_LINES);
  const hasMore = visibleLines < lines.length;
  const shownText = hasMore ? lines.slice(0, visibleLines).join('\n') : text;
  const remaining = Math.max(0, lines.length - visibleLines);

  return (
    <div className="space-y-1.5 min-w-0">
      <pre
        className="p-2.5 rounded-[10px] t-xs t-mono whitespace-pre-wrap break-all m-0"
        style={{ background: 'var(--bg-soft)', color: 'var(--ink-2)', border: '1px solid var(--border)' }}
      >
        {shownText}
        {hasMore ? '\n…' : ''}
      </pre>
      {lines.length > PREVIEW_LINES && (
        <div className="flex flex-wrap items-center gap-3 t-xs">
          {hasMore && (
            <button
              type="button"
              onClick={() => setVisibleLines((n) => n + STEP_LINES)}
              className="hover:underline"
              style={{ color: 'var(--brand)' }}
            >
              展开更多（剩余 {remaining} 行）
            </button>
          )}
          {hasMore && remaining > STEP_LINES && (
            <button
              type="button"
              onClick={() => setVisibleLines(lines.length)}
              className="hover:underline"
              style={{ color: 'var(--ink-3)' }}
            >
              全部展开
            </button>
          )}
          {visibleLines > PREVIEW_LINES && (
            <button
              type="button"
              onClick={() => setVisibleLines(PREVIEW_LINES)}
              className="hover:underline"
              style={{ color: 'var(--ink-3)' }}
            >
              收起
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export interface RouterTraceTriggerProps {
  trace: RouterTraceData;
  routedTo?: string;
  open: boolean;
  onToggle: () => void;
  compact?: boolean;
}

export const RouterTraceTrigger: React.FC<RouterTraceTriggerProps> = ({
  trace,
  routedTo,
  open,
  onToggle,
  compact = true,
}) => {
  const rawAction = trace.decision?.action ?? 'unknown';
  const finalAction = trace.finalAction ?? (routedTo === 'continue_task' ? 'continue_task' : routedTo === 'task' ? 'create_task' : rawAction);
  const conf = typeof trace.decision?.confidence === 'number' ? `${Math.round(trace.decision.confidence * 100)}%` : null;
  const hasNotice = Boolean(trace.parseError || trace.overriddenBy);

  return (
    <button
      type="button"
      onClick={onToggle}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full t-xs whitespace-nowrap shrink-0 hover-soft tr-fast ${
        compact && !open && !hasNotice ? 'opacity-0 group-hover:opacity-100 focus:opacity-100' : ''
      }`}
      style={{ color: trace.parseError ? 'var(--danger)' : trace.overriddenBy ? 'var(--warn)' : 'var(--ink-3)' }}
      title={`Router 透视 · Stage ${String(trace.stage)} · ${finalAction}${conf ? ` (${conf})` : ''}`}
    >
      {open ? <ChevronDown size={12} strokeWidth={1.6} /> : <ChevronRight size={12} strokeWidth={1.6} />}
      <span>{open ? '收起路由' : trace.parseError ? '路由异常' : trace.overriddenBy ? '路由覆写' : '路由'}</span>
    </button>
  );
};

export interface RouterTracePanelProps {
  trace: RouterTraceData;
  routedTo?: string;
}

export const RouterTracePanel: React.FC<RouterTracePanelProps> = ({ trace, routedTo }) => {
  const [copied, setCopied] = useState(false);
  const [openSections, setOpenSections] = useState<Record<TraceSectionId, boolean>>({
    system: false,
    user: false,
    raw: false,
  });

  const rawAction = trace.decision?.action ?? 'unknown';
  const finalAction = trace.finalAction ?? (routedTo === 'continue_task' ? 'continue_task' : routedTo === 'task' ? 'create_task' : rawAction);
  const conf = typeof trace.decision?.confidence === 'number' ? `${Math.round(trace.decision.confidence * 100)}%` : null;

  const toggleSection = (id: TraceSectionId) => {
    setOpenSections((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const copyFullLog = () => {
    const dump = [
      `=== Pegas Router Trace ===`,
      `Stage: ${String(trace.stage)}`,
      trace.model ? `Model: ${trace.model}` : '',
      trace.latencyMs !== undefined ? `Latency: ${trace.latencyMs}ms` : '',
      `Raw Decision Action: ${rawAction}${conf ? ` (${conf})` : ''}`,
      `Final Action: ${finalAction}`,
      trace.overriddenBy ? `Overridden By: ${trace.overriddenBy}` : '',
      trace.parseError ? `Parse Error: ${trace.parseError}` : '',
      `\n--- System Prompt ---\n${trace.systemPrompt}`,
      `\n--- User Prompt ---\n${trace.userPrompt}`,
      `\n--- Raw Response ---\n${trace.rawResponse}`,
      `\n--- Parsed Decision ---\n${JSON.stringify(trace.decision ?? {}, null, 2)}`,
    ].filter(Boolean).join('\n');
    void navigator.clipboard?.writeText(dump).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  const sections: Array<{ id: TraceSectionId; label: string; content: string }> = [
    { id: 'raw', label: '模型响应与解析决策', content: `${trace.rawResponse || '(empty)'}\n\n${JSON.stringify(trace.decision ?? {}, null, 2)}` },
    { id: 'user', label: 'User Prompt（上下文与任务列表）', content: trace.userPrompt },
    { id: 'system', label: 'System Prompt', content: trace.systemPrompt },
  ];

  return (
    <div
      className="w-full min-w-0 overflow-hidden rounded-[14px] p-3 space-y-2.5 t-xs text-left border"
      style={{
        background: 'var(--bg-surface)',
        color: 'var(--ink)',
        borderColor: 'var(--border)',
        boxShadow: 'var(--shadow-card)',
      }}
      data-testid="router-trace-panel"
    >
      {/* Compact Level-1 summary bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b min-w-0" style={{ borderColor: 'var(--border)' }}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 t-mono min-w-0 break-all">
          <span className="font-medium" style={{ color: 'var(--brand)' }}>Stage {String(trace.stage)}</span>
          {trace.model && <span style={{ color: 'var(--ink-2)' }}>{trace.model}</span>}
          {trace.latencyMs !== undefined && <span className="t-num" style={{ color: 'var(--ink-3)' }}>{trace.latencyMs}ms</span>}
          <span style={{ color: 'var(--ink-2)' }}>
            {rawAction === finalAction ? finalAction : `${rawAction} → ${finalAction}`}
            {conf ? ` (${conf})` : ''}
          </span>
        </div>
        <button
          type="button"
          onClick={copyFullLog}
          className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full btn-sec tr-fast shrink-0"
        >
          {copied ? <Check size={12} strokeWidth={1.8} style={{ color: 'var(--ok)' }} /> : <Copy size={12} strokeWidth={1.6} />}
          <span>{copied ? '已复制' : '复制日志'}</span>
        </button>
      </div>

      {trace.parseError && (
        <div className="px-2.5 py-1.5 rounded-[8px] flex items-start gap-2" style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}>
          <AlertTriangle size={13} strokeWidth={1.7} className="shrink-0 mt-0.5" />
          <span className="t-mono break-all">Parse Error: {trace.parseError}</span>
        </div>
      )}

      {trace.overriddenBy && (
        <div className="px-2.5 py-1.5 rounded-[8px] t-mono break-all" style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}>
          Overridden By: {trace.overriddenBy} ({rawAction} → {finalAction})
        </div>
      )}

      {/* Level-2 progressive disclosure sections (all collapsed by default) */}
      <div className="space-y-1.5 min-w-0">
        {sections.map((sec) => {
          const isOpen = openSections[sec.id];
          return (
            <div key={sec.id} className="min-w-0">
              <button
                type="button"
                onClick={() => toggleSection(sec.id)}
                className="inline-flex items-center gap-1 font-medium tr-fast hover:underline"
                style={{ color: isOpen ? 'var(--ink)' : 'var(--ink-2)' }}
              >
                {isOpen ? <ChevronDown size={12} strokeWidth={1.7} /> : <ChevronRight size={12} strokeWidth={1.7} />}
                <span>{sec.label}</span>
              </button>
              {isOpen && (
                <div className="mt-1.5">
                  <ProgressivePre text={sec.content} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
