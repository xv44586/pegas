import React, { useState } from 'react';
import { ChevronDown, ChevronRight, CheckCircle2, AlertCircle, Terminal, FileSearch, FilePenLine, FlaskConical, GitBranch, Brain, Camera, Download } from 'lucide-react';
import { classifyTool } from '../tool-trace/tool-meta.js';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';

function ToolIcon({ icon }: { icon: string }) {
  const props = { size: 15, strokeWidth: 1.6 };
  switch (icon) {
    case 'file-search': return <FileSearch {...props} />;
    case 'file-pen-line': return <FilePenLine {...props} />;
    case 'flask-conical': return <FlaskConical {...props} />;
    case 'git-branch': return <GitBranch {...props} />;
    case 'brain': return <Brain {...props} />;
    case 'camera': return <Camera {...props} />;
    case 'download': return <Download {...props} />;
    default: return <Terminal {...props} />;
  }
}

export interface ToolCallAccordionProps {
  tools: ToolCallItem[];
}

export const ToolCallAccordion: React.FC<ToolCallAccordionProps> = ({ tools }) => {
  const [openIds, setOpenIds] = useState<Record<string, boolean>>({});

  if (tools.length === 0) {
    return (
      <div className="studio-well px-4 py-6 text-center t-sm" style={{ color: 'var(--ink-3)' }}>
        暂无结构化工具调用记录
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {tools.map((item) => {
        const meta = classifyTool(item.name);
        const isOpen = !!openIds[item.id];
        const isRunning = item.status === 'running';
        const isFailed = item.status === 'failed';
        return (
          <div key={item.id} className="studio-well overflow-hidden">
            <button
              type="button"
              onClick={() => setOpenIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left hover-soft tr-fast"
            >
              <div className="min-w-0 flex items-center gap-2.5 flex-1">
                <span style={{ color: 'var(--ink-3)' }}>
                  {isOpen ? <ChevronDown size={15} strokeWidth={1.6} /> : <ChevronRight size={15} strokeWidth={1.6} />}
                </span>
                <span
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full t-sm font-medium shrink-0"
                  style={{ background: 'var(--bg-surface)', color: 'var(--ink-2)', boxShadow: 'var(--shadow-btn-secondary)' }}
                >
                  <ToolIcon icon={meta.icon} />
                  <span>{meta.label}</span>
                </span>
                <span className="t-sm t-mono truncate" style={{ color: 'var(--ink)' }}>
                  {item.name}
                </span>
                <span className="t-sm truncate hidden sm:inline" style={{ color: 'var(--ink-3)' }}>
                  {item.resultSummary || item.args}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0 t-sm t-num">
                <span style={{ color: isFailed ? 'var(--danger)' : isRunning ? 'var(--brand)' : 'var(--ink-3)' }}>
                  {item.duration}
                </span>
                {isRunning ? (
                  <span className="w-2 h-2 rounded-full" style={{ background: 'var(--brand)' }} />
                ) : isFailed ? (
                  <AlertCircle size={15} strokeWidth={1.6} style={{ color: 'var(--danger)' }} />
                ) : (
                  <CheckCircle2 size={15} strokeWidth={1.6} style={{ color: 'var(--ok)' }} />
                )}
              </div>
            </button>

            {isRunning && (
              <div className="px-4 pb-3 space-y-1.5">
                <div className="skel-bar w-3/4" />
                <div className="skel-bar w-1/2" />
              </div>
            )}

            {isOpen && (
              <div className="px-3.5 pb-3.5 pt-1 space-y-2.5 border-t" style={{ borderColor: 'var(--border)' }}>
                <div className="space-y-1">
                  <div className="t-sm font-medium" style={{ color: 'var(--ink-3)' }}>Input 参数</div>
                  <pre
                    className="p-3 rounded-[10px] t-mono t-sm overflow-x-auto whitespace-pre-wrap break-all max-h-40 overflow-y-auto"
                    style={{ background: 'var(--bg-surface)', color: 'var(--ink)' }}
                  >
                    {item.args || '{}'}
                  </pre>
                </div>
                <div className="space-y-1">
                  <div className="t-sm font-medium" style={{ color: 'var(--ink-3)' }}>Output 返回结果</div>
                  <pre
                    className="p-3 rounded-[10px] t-mono t-sm overflow-x-auto whitespace-pre-wrap break-all max-h-56 overflow-y-auto"
                    style={{ background: 'var(--code-bg)', color: 'var(--code-fg)' }}
                  >
                    {item.output || (isRunning ? '正在流式执行中…' : '(空输出)')}
                  </pre>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
