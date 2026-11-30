import React from 'react';
import type { ToolStructuredResult } from '@pegas/contracts';

export interface ToolResultBodyProps {
  structured?: ToolStructuredResult;
  fallbackOutput: string;
  isRunning?: boolean;
  isFailed?: boolean;
}

export const ToolResultBody: React.FC<ToolResultBodyProps> = ({ structured, fallbackOutput, isRunning, isFailed }) => {
  if (!structured) {
    return (
      <pre className={`px-3 py-2 bg-slate-950 font-mono text-[11px] whitespace-pre-wrap border-t border-slate-800 ${isFailed ? 'text-rose-300' : 'text-slate-200'}`}>
        {fallbackOutput}
      </pre>
    );
  }
  switch (structured.kind) {
    case 'recall':
      return (
        <div className="px-3 py-2.5 bg-purple-50/40 dark:bg-purple-950/20 border-t border-purple-100 dark:border-purple-900/50 space-y-1.5">
          {structured.hits.map((h) => (
            <div key={h.id} className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-purple-100 dark:border-purple-900/50 text-[11px] space-y-1">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono font-semibold text-purple-700 dark:text-purple-300">{h.id}</span>
                  <span className="px-1.5 py-0.5 rounded bg-purple-50 dark:bg-purple-950 text-purple-600 dark:text-purple-300 text-[10px]">{h.scope}</span>
                </div>
                <span className="font-mono text-[10px] text-slate-400">score {h.score}</span>
              </div>
              <div className="text-slate-700 dark:text-slate-300 leading-relaxed">{h.text}</div>
            </div>
          ))}
        </div>
      );
    case 'read':
      return (
        <div className="bg-slate-50/80 dark:bg-slate-950/70 border-t border-slate-200/80 dark:border-slate-800 text-[11px] font-mono">
          <div className="px-3 py-1.5 flex items-center justify-between border-b border-slate-200/70 dark:border-slate-800 text-[10px] text-slate-500">
            <span>{structured.file}</span><span>{structured.range}</span>
          </div>
          <div className="py-1.5 overflow-x-auto">
            {structured.lines.map((l) => (
              <div key={l.no} className={`px-3 py-0.5 flex gap-3 ${l.hit ? 'bg-sky-50/90 dark:bg-sky-950/40 text-sky-900 dark:text-sky-200' : 'text-slate-600 dark:text-slate-400'}`}>
                <span className="w-6 text-right text-slate-400 select-none shrink-0">{l.no}</span>
                <span className="whitespace-pre">{l.text}</span>
              </div>
            ))}
          </div>
        </div>
      );
    case 'edit':
      return (
        <div className="bg-slate-50/80 dark:bg-slate-950/70 border-t border-slate-200/80 dark:border-slate-800 text-[11px] font-mono">
          <div className="px-3 py-1.5 flex items-center justify-between border-b border-slate-200/70 dark:border-slate-800 text-[10px]">
            <span className="text-slate-500 truncate">{structured.file}</span>
            <span className="flex items-center gap-1.5 shrink-0">
              <span className="text-emerald-600">+{structured.add}</span>
              <span className="text-rose-500">-{structured.del}</span>
            </span>
          </div>
          <div className="py-1 overflow-x-auto">
            {structured.diff.map((d, idx) => (
              <div key={idx} className={`px-3 py-0.5 whitespace-pre ${d.type === 'add' ? 'bg-emerald-50/90 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300' : d.type === 'del' ? 'bg-rose-50/90 dark:bg-rose-950/40 text-rose-800 dark:text-rose-300' : 'text-slate-500'}`}>
                {d.text}
              </div>
            ))}
          </div>
        </div>
      );
    case 'test': {
      const pct = Math.round((structured.passed / Math.max(1, structured.total)) * 100);
      return (
        <div className="px-3 py-2.5 bg-emerald-50/30 dark:bg-emerald-950/20 border-t border-emerald-100 dark:border-emerald-900/50 space-y-2 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-mono text-[10px]">
              <span className="text-emerald-600 font-semibold">✓ {structured.passed} passed</span>
              {structured.failed > 0 && <span className="text-rose-500 font-semibold">✗ {structured.failed} failed</span>}
              <span className="text-slate-400">共 {structured.total} 用例</span>
            </div>
            <div className="w-20 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
              <div className={`h-full ${isRunning ? 'shimmer-bar' : 'bg-emerald-500'}`} style={{ width: `${pct}%` }} />
            </div>
          </div>
          <div className="space-y-1 font-mono">
            {structured.cases.map((c) => (
              <div key={c.name} className="flex items-center justify-between gap-2 px-2 py-1 rounded-md bg-white dark:bg-slate-900 border border-slate-200/60 dark:border-slate-800">
                <span className={`truncate ${c.status === 'pass' ? 'text-emerald-700 dark:text-emerald-300' : c.status === 'fail' ? 'text-rose-600 dark:text-rose-400' : 'text-indigo-600 dark:text-indigo-300'}`}>
                  {c.status === 'pass' ? '✓' : c.status === 'fail' ? '✗' : '⏳'} {c.name}
                </span>
                <span className="text-[10px] text-slate-400 shrink-0">{c.ms}</span>
              </div>
            ))}
          </div>
        </div>
      );
    }
    case 'vision':
      return (
        <div className="px-3 py-2.5 bg-cyan-50/30 dark:bg-cyan-950/20 border-t border-cyan-100 dark:border-cyan-900/50 space-y-1.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
            <span className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-cyan-200 dark:border-cyan-800 text-cyan-700 dark:text-cyan-300">{structured.viewport}</span>
            <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300">console errors: {structured.consoleErrors}</span>
            <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">{structured.contrast}</span>
          </div>
          <div className="text-[10px] font-mono text-slate-500 truncate">产物路径：{structured.path}</div>
        </div>
      );
    case 'git':
      return (
        <div className="px-3 py-2.5 bg-violet-50/30 dark:bg-violet-950/20 border-t border-violet-100 dark:border-violet-900/50 space-y-2 text-[11px]">
          <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
            <span className="px-1.5 py-0.5 rounded bg-violet-100 dark:bg-violet-950 text-violet-700 dark:text-violet-300">{structured.branch} ← {structured.base}</span>
            <span className="text-slate-500 truncate">{structured.statusText}</span>
          </div>
          {structured.files.length > 0 && (
            <div className="space-y-1 font-mono text-[10px]">
              {structured.files.map((f) => (
                <div key={f.path} className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                  <span className="truncate">{f.path}</span>
                  <span className="shrink-0"><span className="text-emerald-600">+{f.add}</span> <span className="text-rose-500">-{f.del}</span></span>
                </div>
              ))}
            </div>
          )}
        </div>
      );
    case 'media':
      return (
        <div className="px-3 py-2.5 bg-teal-50/30 dark:bg-teal-950/20 border-t border-teal-100 dark:border-teal-900/50 space-y-1.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
            <span className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-teal-200 dark:border-teal-800 text-teal-700 dark:text-teal-300">{structured.format}</span>
            <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">{structured.duration}</span>
            <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">{structured.size}</span>
          </div>
          <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-teal-100 dark:border-teal-900/50 text-slate-700 dark:text-slate-300 leading-relaxed">{structured.transcript}</div>
        </div>
      );
    case 'terminal':
      return (
        <div className="bg-slate-950 border-t border-slate-800 font-mono text-[11px]">
          <div className="px-3 py-1.5 flex items-center justify-between border-b border-slate-800 text-[10px]">
            <span className="text-slate-400">$ {structured.cmd}</span>
            <span className={structured.exitCode === 0 ? 'text-emerald-400' : 'text-rose-400'}>exit {structured.exitCode}</span>
          </div>
          <pre className={`px-3 py-2 whitespace-pre-wrap ${structured.exitCode !== 0 ? 'text-rose-300' : 'text-slate-200'}`}>{structured.stdout}</pre>
        </div>
      );
  }
};
