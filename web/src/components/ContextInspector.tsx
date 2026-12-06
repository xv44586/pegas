import React, { useState } from 'react';
import type { TaskDetailPayload } from '../api/client.js';

export interface ContextInspectorProps {
  snapshot?: TaskDetailPayload['contextSnapshot'];
  audit: TaskDetailPayload['audit'];
}

export const ContextInspector: React.FC<ContextInspectorProps> = ({ snapshot, audit }) => {
  const [openKey, setOpenKey] = useState<string | null>('systemPrompt');

  if (!snapshot) {
    return <div className="p-4 rounded-xl border border-dashed border-slate-200 dark:border-slate-800 text-slate-400 text-center">该任务暂无冻结 Context 快照。</div>;
  }

  const tb = snapshot.tokenBreakdown;
  const toolAuditText = audit
    .filter((a) => a.entryType === 'tool_call')
    .map((a) => `[${a.createdAt.slice(11, 19)}] ${a.summary}`)
    .join('\n');

  const toolResultTokens = tb?.toolResults || Math.ceil(toolAuditText.length / 3);
  const total = Math.max(1, (tb?.total ?? 0) + (tb?.toolResults ? 0 : toolResultTokens));
  const windowSize = tb?.windowSize ?? 128_000;
  const fillPct = Math.min(100, Number(((total / windowSize) * 100).toFixed(2)));

  const segments = [
    {
      key: 'systemPrompt',
      label: '1. System Prompt',
      color: 'bg-indigo-500',
      tokens: tb?.systemPrompt ?? 0,
      content: snapshot.sections?.systemPrompt || '(内置默认 System Prompt)',
    },
    {
      key: 'manualAndPinned',
      label: '2. Manual & Pinned Memory',
      color: 'bg-purple-500',
      tokens: tb?.manualAndPinned ?? ((tb?.userPreferences ?? 0) + (tb?.projectSummary ?? 0)),
      content: snapshot.sections?.manualAndPinned || [snapshot.userPreferences, snapshot.projectSummary].filter(Boolean).join('\n\n') || '(暂无已注入记忆)',
    },
    {
      key: 'toolsAndMcp',
      label: '3. Tools & MCP Schema',
      color: 'bg-amber-500',
      tokens: tb?.toolsAndMcp ?? 0,
      content: snapshot.sections?.toolsAndMcp || '(未挂载外部工具定义)',
    },
    ...(tb?.projectInstructions || snapshot.sections?.projectInstructions ? [{
      key: 'projectInstructions',
      label: '4. Project Instructions (AGENTS.md)',
      color: 'bg-teal-500',
      tokens: tb?.projectInstructions ?? 0,
      content: snapshot.sections?.projectInstructions || '(已注入项目规范)',
    }] : []),
    {
      key: 'taskAndHistory',
      label: tb?.projectInstructions || snapshot.sections?.projectInstructions ? '5. User Input & Task Brief' : '4. User Input & Task Brief',
      color: 'bg-sky-500',
      tokens: tb?.taskAndHistory ?? ((tb?.taskBrief ?? 0) + (tb?.upstreamDeliveries ?? 0)),
      content: snapshot.sections?.taskAndHistory || snapshot.taskBrief || '(空)',
    },
    {
      key: 'toolResults',
      label: '5. Tool Call Results',
      color: 'bg-emerald-500',
      tokens: toolResultTokens,
      content: toolAuditText || '(尚未产生工具调用结果)',
    },
  ];

  return (
    <div className="space-y-3 text-xs">
      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-slate-800 dark:text-slate-100">Context 五段透视</span>
          <div className="flex items-center gap-1.5 font-mono text-[10px]">
            <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300">
              {total.toLocaleString()} / {windowSize.toLocaleString()} tok ({fillPct}%)
            </span>
            <span className="px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300">
              {tb?.source === 'counted' ? '上游实测' : '本地估算'}
            </span>
          </div>
        </div>
        <div className="h-2 w-full rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden flex">
          {segments.map((s) => (
            <div
              key={s.key}
              className={`h-full ${s.color}`}
              style={{ width: `${Math.max(s.tokens > 0 ? 3 : 0, Math.round((s.tokens / total) * 100))}%` }}
              title={`${s.label}: ${s.tokens} tok`}
            />
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        {segments.map((s) => {
          const isOpen = openKey === s.key;
          return (
            <div key={s.key} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
              <button
                type="button"
                onClick={() => setOpenKey(isOpen ? null : s.key)}
                className="w-full px-3 py-2 flex items-center justify-between gap-2 hover:bg-slate-50 dark:hover:bg-slate-800/60 text-left"
              >
                <span className="flex items-center gap-2 font-medium text-slate-800 dark:text-slate-200">
                  <span className={`w-2 h-2 rounded-full ${s.color}`} />
                  {s.label}
                </span>
                <span className="font-mono text-[10px] text-slate-500">
                  {s.tokens.toLocaleString()} tok · {isOpen ? '收起 ▾' : '展开明细 ▸'}
                </span>
              </button>
              {isOpen && (
                <pre className="px-3 py-2.5 bg-slate-50 dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800 font-mono text-[11px] whitespace-pre-wrap break-words text-slate-700 dark:text-slate-300 max-h-60 overflow-y-auto">
                  {s.content}
                </pre>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
