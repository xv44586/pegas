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

export interface RouterTracePanelProps {
  trace: RouterTraceData;
  routedTo?: string;
  compact?: boolean;
}

export const RouterTracePanel: React.FC<RouterTracePanelProps> = ({ trace, routedTo, compact = true }) => {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const rawAction = trace.decision?.action ?? 'unknown';
  const finalAction = trace.finalAction ?? (routedTo === 'continue_task' ? 'continue_task' : routedTo === 'task' ? 'create_task' : rawAction);
  const conf = typeof trace.decision?.confidence === 'number' ? `${Math.round(trace.decision.confidence * 100)}%` : null;
  const hasNotice = Boolean(trace.parseError || trace.overriddenBy);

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

  return (
    <div className={open ? 'max-w-[94%] w-full flex flex-col items-end' : 'inline-flex flex-col items-end'}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full t-sm whitespace-nowrap hover-soft tr-fast ${
          compact && !open && !hasNotice ? 'opacity-0 group-hover:opacity-100 focus:opacity-100' : ''
        }`}
        style={{ color: trace.parseError ? 'var(--danger)' : trace.overriddenBy ? 'var(--warn)' : 'var(--ink-3)' }}
        title={`Router 透视 · Stage ${String(trace.stage)} · ${finalAction}${conf ? ` (${conf})` : ''}`}
      >
        {open ? <ChevronDown size={12} strokeWidth={1.6} /> : <ChevronRight size={12} strokeWidth={1.6} />}
        <span>{compact && !open ? (trace.parseError ? '路由异常' : trace.overriddenBy ? '路由覆写' : '路由') : `Router 透视 · Stage ${String(trace.stage)} · ${finalAction}`}</span>
        {(!compact || open) && conf && <span className="t-num opacity-75">（{conf}）</span>}
      </button>

      {open && (
        <div
          className="w-full mt-2 rounded-[16px] p-4 space-y-3 t-sm text-left"
          style={{ background: 'var(--code-bg)', color: 'var(--code-fg)', boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-white/10">
            <div className="flex flex-wrap items-center gap-2 t-mono">
              <span style={{ color: '#93C5FD' }}>Stage {String(trace.stage)}</span>
              {trace.model && <span className="opacity-75">· {trace.model}</span>}
              {trace.latencyMs !== undefined && <span className="t-num opacity-75">· {trace.latencyMs}ms</span>}
              <span className="opacity-75">· raw={rawAction} → final={finalAction}</span>
            </div>
            <button
              type="button"
              onClick={copyFullLog}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/15 tr-fast"
            >
              {copied ? <Check size={13} strokeWidth={1.8} /> : <Copy size={13} strokeWidth={1.6} />}
              <span>{copied ? '已复制完整日志' : '复制完整日志'}</span>
            </button>
          </div>

          {trace.parseError && (
            <div className="px-3 py-2 rounded-[10px] flex items-start gap-2" style={{ background: 'rgba(229, 72, 77, 0.2)', color: '#FCA5A5' }}>
              <AlertTriangle size={14} strokeWidth={1.7} className="shrink-0 mt-0.5" />
              <span className="t-mono break-all">Parse/Schema Error: {trace.parseError}</span>
            </div>
          )}

          {trace.overriddenBy && (
            <div className="px-3 py-1.5 rounded-[10px] t-mono" style={{ background: 'rgba(194, 120, 3, 0.22)', color: '#FDE68A' }}>
              Overridden By: {trace.overriddenBy} (LLM returned {rawAction}, final routed to {finalAction})
            </div>
          )}

          <div className="space-y-1">
            <div className="opacity-65 font-medium">System Prompt</div>
            <pre className="p-2.5 rounded-[10px] bg-black/35 t-mono whitespace-pre-wrap break-words m-0 max-h-48 overflow-y-auto clean-scroll">
              {trace.systemPrompt}
            </pre>
          </div>

          <div className="space-y-1">
            <div className="opacity-65 font-medium">User Prompt（含用户记忆、项目路径、活跃与最近任务、时间线）</div>
            <pre className="p-2.5 rounded-[10px] bg-black/35 t-mono whitespace-pre-wrap break-words m-0 max-h-72 overflow-y-auto clean-scroll">
              {trace.userPrompt}
            </pre>
          </div>

          <div className="space-y-1">
            <div className="opacity-65 font-medium">Raw LLM Response（模型原始返回）</div>
            <pre className="p-2.5 rounded-[10px] bg-black/35 t-mono whitespace-pre-wrap break-words m-0 max-h-44 overflow-y-auto clean-scroll" style={{ color: '#86EFAC' }}>
              {trace.rawResponse}
            </pre>
          </div>

          <div className="space-y-1">
            <div className="opacity-65 font-medium">Parsed Decision JSON</div>
            <pre className="p-2.5 rounded-[10px] bg-black/35 t-mono whitespace-pre-wrap break-words m-0 max-h-40 overflow-y-auto clean-scroll">
              {JSON.stringify(trace.decision ?? {}, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
